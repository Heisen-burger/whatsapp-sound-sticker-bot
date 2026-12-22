'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const baileys = require('@whiskeysockets/baileys');
const { unzipSync } = require('fflate');
/** A minimal extended WebP, different for each `seed`. */
const fakeWebp = (seed) => {
    const vp8x = Buffer.alloc(18);
    vp8x.write('VP8X');
    vp8x.writeUInt32LE(10, 4);
    const anmf = Buffer.concat([Buffer.from('ANMF'), Buffer.from([16, 0, 0, 0]), Buffer.alloc(16, seed)]);
    const body = Buffer.concat([Buffer.from('WEBP'), vp8x, anmf]);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    return Buffer.concat([Buffer.from('RIFF'), size, body]);
};

const {
    registerPackMediaTypes, encryptMedia, buildPackZip, buildPackMessageFields, sendNativePack
} = require('../../src/whatsapp/sticker-pack');

test.before(registerPackMediaTypes);

test('registerPackMediaTypes adds the upload paths and key names Baileys lacks', () => {
    assert.equal(baileys.MEDIA_PATH_MAP['sticker-pack'], '/mms/sticker-pack');
    assert.equal(baileys.MEDIA_PATH_MAP['thumbnail-sticker-pack'], '/mms/thumbnail-sticker-pack');
    assert.equal(baileys.MEDIA_HKDF_KEY_MAPPING['sticker-pack'], 'Sticker Pack');
    assert.equal(baileys.MEDIA_HKDF_KEY_MAPPING['thumbnail-sticker-pack'], 'Sticker Pack Thumbnail');
});

test('encryptMedia produces exactly what Baileys produces for the same key and media type', async () => {
    const plain = crypto.randomBytes(5000);
    const stream = await baileys.encryptedStream(plain, 'sticker-pack');
    try {
        const mine = await encryptMedia(plain, stream.mediaKey, 'sticker-pack');
        assert.ok(mine.enc.equals(fs.readFileSync(stream.encFilePath)), 'ciphertext and MAC match Baileys');
        assert.ok(mine.fileSha256.equals(stream.fileSha256));
        assert.ok(mine.fileEncSha256.equals(stream.fileEncSha256));
    } finally {
        fs.rmSync(stream.encFilePath, { force: true });
    }
});

test('the thumbnail key name differs from the pack key name', async () => {
    const key = crypto.randomBytes(32);
    const a = await encryptMedia(Buffer.from('same'), key, 'sticker-pack');
    const b = await encryptMedia(Buffer.from('same'), key, 'thumbnail-sticker-pack');
    assert.ok(!a.enc.equals(b.enc));
});

test('buildPackZip stores every sticker and the tray icon under hash names', () => {
    const stickers = [{ name: 'a', webp: Buffer.from('webp-a') }, { name: 'b', webp: Buffer.from('webp-b') }];
    const { zip, entries, trayFileName } = buildPackZip(stickers, Buffer.from('png'));
    const files = unzipSync(new Uint8Array(zip));
    assert.equal(Object.keys(files).length, 3);
    assert.ok(entries.every((e) => /^\d\d_[A-Za-z0-9%]+\.webp$/.test(e.fileName) && files[e.fileName]));
    assert.match(trayFileName, /\.png$/);
    assert.equal(Buffer.from(files[trayFileName]).toString(), 'png');
});

test('buildPackMessageFields fills the pack fields and survives a protobuf round trip', () => {
    const { zip, entries, trayFileName } = buildPackZip([{ name: 'a', webp: Buffer.from('w') }], Buffer.from('png'));
    const media = (n) => ({ mediaKey: Buffer.alloc(32, n), fileSha256: Buffer.alloc(32, n), fileEncSha256: Buffer.alloc(32, n + 1), directPath: `/v/${n}` });
    const fields = buildPackMessageFields({
        name: 'Cats', publisher: 'Me', entries, trayFileName, trayPng: Buffer.from('png'), zip,
        packMedia: media(1), thumbnailMedia: media(2), thumbnailSize: 252, id: 'pack-id', now: 1_700_000_000_000
    });
    const decoded = baileys.proto.Message.StickerPackMessage.decode(baileys.proto.Message.StickerPackMessage.encode(fields).finish());
    assert.equal(decoded.name, 'Cats');
    assert.equal(decoded.stickerPackId, 'pack-id');
    assert.equal(decoded.stickers.length, 1);
    assert.equal(decoded.stickers[0].fileName, entries[0].fileName);
    assert.equal(decoded.stickers[0].isAnimated, true);
    assert.equal(decoded.directPath, '/v/1');
    assert.equal(decoded.thumbnailDirectPath, '/v/2');
    assert.equal(Number(decoded.fileLength), zip.length);
    assert.equal(decoded.stickerPackOrigin, baileys.proto.Message.StickerPackMessage.StickerPackOrigin.USER_CREATED);
});

test('sendNativePack uploads the pack and its thumbnail, then relays one stickerPackMessage', async () => {
    const uploads = [];
    const relayed = [];
    const sock = {
        user: { id: '111:1@s.whatsapp.net' },
        waUploadToServer: async (file, options) => { uploads.push({ file, ...options, size: fs.statSync(file).size }); return { directPath: `/v/${options.mediaType}` }; },
        relayMessage: async (jid, message, options) => { relayed.push({ jid, message, options }); }
    };
    const connection = { waitForOpen: async () => sock, rememberSent: () => {} };
    const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'pack-send-'));
    try {
        const info = await sendNativePack(connection, '393331234567@s.whatsapp.net', {
            name: 'Cats', publisher: 'Me', stickers: [{ name: 'a', webp: Buffer.from('w') }],
            trayPng: Buffer.from('png'), thumbnailJpg: Buffer.from('jpg'), dir
        });
        assert.deepEqual(uploads.map((u) => u.mediaType), ['sticker-pack', 'thumbnail-sticker-pack']);
        assert.ok(uploads.every((u) => u.fileEncSha256B64 && u.size > 0));
        assert.equal(fs.readdirSync(dir).length, 0, 'temporary encrypted files are removed');
        assert.equal(relayed.length, 1);
        const pack = relayed[0].message.stickerPackMessage;
        assert.equal(pack.name, 'Cats');
        assert.equal(pack.directPath, '/v/sticker-pack');
        assert.equal(pack.thumbnailDirectPath, '/v/thumbnail-sticker-pack');
        assert.equal(info.stickers, 1);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('sniffFile tells audio from images inside a pack zip', () => {
    const { sniffFile } = require('../../src/whatsapp/inspect');
    const bytes = (text) => new Uint8Array(Buffer.from(text.padEnd(16, '\0'), 'latin1'));
    assert.equal(sniffFile(bytes('OggS')), 'audio/ogg');
    assert.equal(sniffFile(bytes('RIFF\0\0\0\0WEBP')), 'image/webp');
    assert.equal(sniffFile(bytes('RIFF\0\0\0\0WAVE')), 'audio/wav');
    assert.equal(sniffFile(bytes('ID3')), 'audio/mpeg');
    assert.equal(sniffFile(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])), 'image/png');
    assert.equal(sniffFile(bytes('hello')), 'unknown');
});

test('findPackPayload finds a sticker pack at any depth of a raw message', () => {
    const { findPackPayload } = require('../../src/whatsapp/inspect');
    const { proto } = baileys;
    const pack = { stickerPackId: 'id-1', name: 'Cats', publisher: 'Me', stickers: [{ fileName: 'a.webp', isAnimated: true }] };
    const plain = Buffer.from(proto.Message.encode({ stickerPackMessage: pack }).finish());
    const wrapped = Buffer.from(proto.Message.encode({ ephemeralMessage: { message: { stickerPackMessage: pack } } }).finish());
    const deviceSent = Buffer.from(proto.Message.encode({ deviceSentMessage: { destinationJid: 'x@s.whatsapp.net', message: { stickerPackMessage: pack } } }).finish());
    for (const raw of [plain, wrapped, deviceSent]) {
        const found = findPackPayload(raw);
        assert.ok(found, 'pack found');
        assert.equal(proto.Message.StickerPackMessage.decode(found).name, 'Cats');
    }
    assert.equal(findPackPayload(Buffer.from(proto.Message.encode({ conversation: 'hello' }).finish())), null);
});

test('a pack sticker with sound gets field 8 {audio file name, SHA-256, mimetype} and its .opus file in the zip', () => {
    const { installPackAudioPatch } = require('../../src/pack-audio-patch');
    const { parseRawFields, findBytesField } = require('../../src/protobuf');
    installPackAudioPatch(baileys.proto);
    const ogg = Buffer.from('OggS-fake-opus-audio');
    const { zip, entries } = buildPackZip([{ name: 'a', webp: fakeWebp(1), ogg }, { name: 'b', webp: Buffer.from('webp-b') }], Buffer.from('png'));

    const files = unzipSync(new Uint8Array(zip));
    assert.equal(entries[0].audioFileName, `${crypto.createHash('sha256').update(ogg).digest('base64').replace(/\//g, '-')}.opus`);
    assert.equal(Buffer.from(files[entries[0].audioFileName]).toString(), 'OggS-fake-opus-audio');
    assert.equal(entries[1].audioFileName, undefined);

    const encode = (entry) => Buffer.from(baileys.proto.Message.StickerPackMessage.Sticker.encode({ fileName: entry.fileName, isAnimated: true }).finish());
    const withSound = parseRawFields(encode(entries[0]));
    const ref = parseRawFields(findBytesField(withSound, 8).payload);
    assert.equal(findBytesField(ref, 1).payload.toString(), entries[0].audioFileName);
    assert.ok(findBytesField(ref, 2).payload.equals(crypto.createHash('sha256').update(ogg).digest()));
    assert.equal(findBytesField(ref, 3).payload.toString(), 'audio/ogg; codecs=opus');
    assert.equal(findBytesField(parseRawFields(encode(entries[1])), 8), undefined, 'a sticker without sound gets no field 8');
});

test('the audio reference survives the whole StickerPackMessage encoding and uses THIRD_PARTY origin', () => {
    const { installPackAudioPatch } = require('../../src/pack-audio-patch');
    const { parseRawFields, findBytesField, findVarint } = require('../../src/protobuf');
    installPackAudioPatch(baileys.proto);
    const { zip, entries, trayFileName } = buildPackZip([{ name: 'a', webp: fakeWebp(5), ogg: Buffer.from('o') }], Buffer.from('png'));
    const media = (n) => ({ mediaKey: Buffer.alloc(32, n), fileSha256: Buffer.alloc(32, n), fileEncSha256: Buffer.alloc(32, n), directPath: `/v/${n}` });
    const fields = buildPackMessageFields({ name: 'P', publisher: 'Me', entries, trayFileName, trayPng: Buffer.from('png'), zip, packMedia: media(1), thumbnailMedia: media(2), thumbnailSize: 252 });
    assert.equal(fields.stickerPackOrigin, baileys.proto.Message.StickerPackMessage.StickerPackOrigin.THIRD_PARTY);
    assert.match(fields.imageDataHash, /^[0-9a-f]{64}$/);
    const raw = Buffer.from(baileys.proto.Message.StickerPackMessage.encode(fields).finish());
    const stickerField = findBytesField(parseRawFields(raw), 4);
    assert.ok(findBytesField(parseRawFields(stickerField.payload), 8), 'field 8 present inside the pack sticker');
    assert.equal(findVarint(parseRawFields(raw), 22), 1);
});

test('readPackAudioRefs reads field 8 of every pack sticker, which Baileys drops', () => {
    const { readPackAudioRefs } = require('../../src/whatsapp/inspect');
    const { installPackAudioPatch } = require('../../src/pack-audio-patch');
    installPackAudioPatch(baileys.proto);
    const ogg = Buffer.from('opus-bytes');
    const { entries } = buildPackZip([{ name: 'a', webp: fakeWebp(4), ogg }, { name: 'b', webp: Buffer.from('w2') }], Buffer.from('png'));
    const raw = Buffer.from(baileys.proto.Message.StickerPackMessage.encode({
        stickerPackId: 'pack-1', name: 'P', stickers: entries.map((e) => ({ fileName: e.fileName, isAnimated: true }))
    }).finish());
    const { id, refs } = readPackAudioRefs(raw);
    assert.equal(id, 'pack-1');
    assert.equal(refs.length, 1);
    assert.equal(refs[0].sticker, entries[0].fileName);
    assert.equal(refs[0].audio, entries[0].audioFileName);
    assert.equal(refs[0].hashHex, crypto.createHash('sha256').update(ogg).digest('hex'));
    assert.equal(refs[0].mimetype, 'audio/ogg; codecs=opus');
});

test('the decode inspector hands every incoming pack to the analysis once, even when wrapped', () => {
    const { installDecodeInspector } = require('../../src/whatsapp/inspect');
    const { proto } = baileys;
    const originalDecode = proto.Message.decode;
    const seen = [];
    test.mock.method(console, 'log', () => {});
    try {
        installDecodeInspector(proto, '!a', (pack) => seen.push(pack));
        const pack = { stickerPackId: 'pack-xyz', name: 'Cats', publisher: 'Me', stickers: [{ fileName: 'a.webp' }] };
        const raw = Buffer.from(proto.Message.encode({ ephemeralMessage: { message: { stickerPackMessage: pack } } }).finish());
        proto.Message.decode(new Uint8Array(raw));
        proto.Message.decode(new Uint8Array(raw));
        assert.equal(seen.length, 1, 'analysed once');
        assert.equal(seen[0].stickerPackId, 'pack-xyz');
        assert.equal(seen[0].name, 'Cats');
    } finally {
        proto.Message.decode = originalDecode;
        test.mock.restoreAll();
    }
});

test('the same video twice is one pack sticker, equal images with different sounds are two', () => {
    const webp = fakeWebp(2);
    const same = buildPackZip([{ name: 'a', webp, ogg: Buffer.from('1') }, { name: 'b', webp, ogg: Buffer.from('1') }], Buffer.from('png'));
    assert.equal(same.entries.length, 1);
    const other = buildPackZip([{ name: 'a', webp, ogg: Buffer.from('1') }, { name: 'b', webp, ogg: Buffer.from('2') }], Buffer.from('png'));
    assert.equal(other.entries.length, 2);
    assert.notEqual(other.entries[0].fileName, other.entries[1].fileName);
    assert.notEqual(other.entries[0].audioFileName, other.entries[1].audioFileName);
});

test('pack file names follow the pack with sound seen in a channel', () => {
    // A SHA-256 whose base64 form has "/" must not create a folder inside the zip.
    const ogg = Array.from({ length: 200 }, (_, i) => Buffer.from(`sound-${i}`))
        .find((data) => crypto.createHash('sha256').update(data).digest('base64').includes('/'));
    const webp = fakeWebp(3);
    const { entries } = buildPackZip([{ name: 'a', webp, ogg }], Buffer.from('png'));
    assert.match(entries[0].fileName, /^00_[A-Za-z0-9%]+\.webp$/);
    assert.ok(!entries[0].audioFileName.includes('/'));
    assert.ok(entries[0].audioFileName.includes('-'));
});

test('a sticker with sound names it in its EXIF metadata, and its file is named after the final bytes', () => {
    const ogg = Buffer.from('OggS-audio');
    const webp = fakeWebp(9);
    const pack = { id: 'pack-1', name: 'Cats', publisher: 'Me' };
    const { zip, entries } = buildPackZip([{ name: 'a', webp, ogg }, { name: 'b', webp: fakeWebp(8) }], Buffer.from('png'), pack);
    const files = unzipSync(new Uint8Array(zip));
    const stored = Buffer.from(files[entries[0].fileName]);

    assert.equal(entries[0].fileName, `00_${encodeURIComponent(crypto.createHash('sha256').update(stored).digest('base64'))}.webp`);
    assert.equal(stored.readUInt32LE(4), stored.length - 8, 'RIFF size matches');
    assert.ok(stored[20] & 0x08, 'VP8X says there is EXIF');
    const at = stored.indexOf('EXIF');
    const exif = stored.subarray(at + 8, at + 8 + stored.readUInt32LE(at + 4));
    assert.equal(exif.toString('latin1', 0, 2), 'MM');
    assert.equal(exif.readUInt32BE(14), exif.length - 22);
    assert.deepEqual(JSON.parse(exif.subarray(22).toString()), {
        'sticker-pack-id': 'pack-1', 'sticker-pack-name': 'Cats', 'sticker-pack-publisher': 'Me',
        'sound-sha256': crypto.createHash('sha256').update(ogg).digest('base64')
    });
    assert.ok(Buffer.from(files[entries[1].fileName]).equals(fakeWebp(8)), 'a sticker without sound is left as it is');
});

test('setStickerMetadata replaces an existing EXIF chunk and refuses a simple WebP', () => {
    const { setStickerMetadata } = require('../../src/media/webp-exif');
    const twice = setStickerMetadata(setStickerMetadata(fakeWebp(1), { a: 1 }), { a: 2 });
    assert.equal(twice.indexOf('EXIF'), twice.lastIndexOf('EXIF'));
    assert.ok(twice.includes('{"a":2}'));
    assert.throws(() => setStickerMetadata(Buffer.from('RIFF\0\0\0\0WEBPVP8 xxxxxxxxxxxxxxxxxx'), {}), /extended WebP/);
});
