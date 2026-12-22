'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zipSync } = require('fflate');
const { sendStickerPack, packNameOf, cleanPackName, handleOutboxJob } = require('../../src/pack');
const { UserError } = require('../../src/errors');

const config = { saveOutputs: false, outputsDir: '', keepOutputs: 5, packSendDelayMs: 0, maxPackStickers: 30, maxZipUncompressedBytes: 10_000_000, debug: false };

test.beforeEach(() => test.mock.method(console, 'log', () => {}));
test.afterEach(() => test.mock.restoreAll());

test('cleanPackName strips control characters, collapses spaces and caps the length', () => {
    assert.equal(cleanPackName('  My\n\tpack  ', 'x'), 'My pack');
    assert.equal(cleanPackName('', 'fallback'), 'fallback');
    assert.equal(cleanPackName('a'.repeat(200), 'x').length, 60);
});

test('packNameOf prefers the caption text after the command, then the file name', () => {
    assert.equal(packNameOf({ caption: '!a Funny cats', fileName: 'cats.zip' }), 'Funny cats');
    assert.equal(packNameOf({ caption: '!a', fileName: 'cats.zip' }), 'cats');
    assert.equal(packNameOf({ caption: '!a' }), 'Sticker pack');
});

/** Records what a pack sends; `failOn` names the items whose conversion fails. */
function harness({ failOn = {} } = {}) {
    const texts = [];
    const stickers = [];
    return {
        texts, stickers,
        steps: {
            makeSticker: async (cfg, { video, webp, ogg }) => {
                const name = fs.existsSync(video) ? fs.readFileSync(video, 'utf8') : path.basename(video);
                if (failOn[name]) throw failOn[name];
                fs.writeFileSync(webp, `webp-${name}`);
                fs.writeFileSync(ogg, `ogg-${name}`);
                return { finalDuration: 2 };
            },
            sendSticker: async (connection, chat) => { stickers.push(chat); },
            sendMessage: async (connection, chat, text) => { texts.push(text); }
        }
    };
}

test('sendStickerPack sends every sticker, in order, with an intro and a summary', async () => {
    const h = harness();
    const items = [{ name: 'a.mp4', data: Buffer.from('a') }, { name: 'b.mp4', data: Buffer.from('b') }];
    const result = await sendStickerPack({ connection: {}, config }, 'chat@s.whatsapp.net', items, { name: 'Cats', notes: ['1 file was ignored.'] }, h.steps);
    assert.deepEqual(result, { total: 2, sent: 2, failed: [] });
    assert.equal(h.stickers.length, 2);
    assert.match(h.texts[0], /Sticker pack "Cats": making 2 stickers/);
    assert.match(h.texts[1], /2 of 2 stickers sent\.\n1 file was ignored\./);
});

test('one failing video is skipped and named, the others still arrive', async () => {
    const h = harness({ failOn: { b: new UserError('That video has no audio, so it cannot become a sticker with sound.') } });
    const items = ['a', 'b', 'c'].map((n) => ({ name: `${n}.mp4`, data: Buffer.from(n) }));
    const result = await sendStickerPack({ connection: {}, config }, 'chat', items, { name: 'P' }, h.steps);
    assert.equal(result.sent, 2);
    assert.deepEqual(result.failed, [{ name: 'b.mp4', reason: 'That video has no audio, so it cannot become a sticker with sound.' }]);
    assert.match(h.texts.at(-1), /2 of 3 stickers sent\.\nSkipped b\.mp4: That video has no audio/);
});

test('an unexpected conversion error gives a generic reason, never internal details', async () => {
    const h = harness({ failOn: { a: new Error('ffmpeg exploded at /secret/path') } });
    const result = await sendStickerPack({ connection: {}, config }, 'chat', [{ name: 'a.mp4', data: Buffer.from('a') }], { name: 'P' }, h.steps);
    assert.equal(result.failed[0].reason, 'it could not be converted');
    assert.ok(!h.texts.join('\n').includes('/secret/path'));
});

test('handleOutboxJob rejects an invalid number and a number that is not on WhatsApp', async () => {
    const connection = { waitForOpen: async () => ({ onWhatsApp: async () => [{ exists: false }] }) };
    await assert.rejects(handleOutboxJob({ connection, config }, { dir: '.', to: '12345', files: [] }), /not a valid number/);
    await assert.rejects(handleOutboxJob({ connection, config }, { dir: '.', to: '393331234567', files: [] }), /not on WhatsApp/);
});

test('handleOutboxJob without any video fails instead of sending an empty pack', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-job-'));
    try {
        fs.writeFileSync(path.join(dir, '001-notes.txt'), 'x');
        fs.writeFileSync(path.join(dir, '002-empty.zip'), Buffer.from(zipSync({ 'readme.txt': new Uint8Array(3).fill(1) })));
        const connection = { waitForOpen: async () => ({ onWhatsApp: async () => [{ exists: true, jid: '393331234567@s.whatsapp.net' }] }) };
        await assert.rejects(handleOutboxJob({ connection, config },
            { dir, to: '393331234567', files: ['001-notes.txt', '002-empty.zip'] }), /no video to send/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

/** Like harness(), plus recording of the native pack. */
function packHarness(options) {
    const h = harness(options);
    h.packs = [];
    h.steps.makeTray = async () => ({ trayPng: Buffer.from('png'), thumbnailJpg: Buffer.from('jpg') });
    h.steps.sendPack = async (connection, chat, pack) => {
        if (h.packFails) throw new Error('upload refused');
        h.packs.push({ chat, name: pack.name, publisher: pack.publisher, stickers: pack.stickers.map((s) => s.name), sound: pack.stickers.map((s) => Boolean(s.ogg)) });
        return { stickerPackId: 'id', stickers: pack.stickers.length, zipBytes: 2048 };
    };
    return h;
}
const items3 = () => ['a', 'b', 'c'].map((n) => ({ name: `${n}.mp4`, data: Buffer.from(n) }));

test('format "stickers" never builds a native pack', async () => {
    const h = packHarness();
    await sendStickerPack({ connection: {}, config }, 'chat', items3(), { name: 'P' }, h.steps);
    assert.equal(h.packs.length, 0);
    assert.equal(h.stickers.length, 3);
});

test('format "both" sends the sound stickers, then one native pack with every sticker that worked', async () => {
    const h = packHarness({ failOn: { b: new UserError('That video has no audio, so it cannot become a sticker with sound.') } });
    const result = await sendStickerPack({ connection: {}, config: { ...config, packFormat: 'both', packPublisher: 'Me' } }, 'chat', items3(), { name: 'P' }, h.steps);
    assert.equal(h.stickers.length, 2);
    assert.deepEqual(h.packs, [{ chat: 'chat', name: 'P', publisher: 'Me', stickers: ['a.mp4', 'c.mp4'], sound: [true, true] }]);
    assert.equal(result.sent, 2);
    assert.match(h.texts[0], /then the pack/);
});

test('format "native" sends only the pack', async () => {
    const h = packHarness();
    const result = await sendStickerPack({ connection: {}, config: { ...config, packFormat: 'native' } }, 'chat', items3(), { name: 'P' }, h.steps);
    assert.equal(h.stickers.length, 0);
    assert.equal(h.packs[0].stickers.length, 3);
    assert.equal(result.sent, 3);
    assert.match(h.texts[0], /making a pack of 3 stickers/);
});

test('when the native pack fails, "both" keeps the stickers and says so, "native" reports nothing sent', async () => {
    const both = packHarness();
    both.packFails = true;
    const r1 = await sendStickerPack({ connection: {}, config: { ...config, packFormat: 'both' } }, 'chat', items3(), { name: 'P' }, both.steps);
    assert.equal(r1.sent, 3);
    assert.match(both.texts.at(-1), /The sticker pack itself could not be sent\./);

    const native = packHarness();
    native.packFails = true;
    const r2 = await sendStickerPack({ connection: {}, config: { ...config, packFormat: 'native' } }, 'chat', items3(), { name: 'P' }, native.steps);
    assert.equal(r2.sent, 0);
    assert.equal(r2.failed.length, 3);
});

test('PACK_NATIVE_AUDIO=0 builds the pack without sound', async () => {
    const h = packHarness();
    await sendStickerPack({ connection: {}, config: { ...config, packFormat: 'native', packNativeAudio: false } }, 'chat', items3(), { name: 'P' }, h.steps);
    assert.deepEqual(h.packs[0].sound, [false, false, false]);
});

test('a tray icon that cannot be made does not fail the stickers, and a native-only pack reports nothing sent', async () => {
    for (const [packFormat, sent] of [['both', 3], ['native', 0]]) {
        const h = packHarness();
        h.steps.makeTray = async () => { throw new Error('ffmpeg'); };
        const result = await sendStickerPack({ connection: {}, config: { ...config, packFormat } }, 'chat', items3(), { name: 'P' }, h.steps);
        assert.equal(result.sent, sent, packFormat);
        assert.equal(h.packs.length, 0);
        assert.equal(h.stickers.length, packFormat === 'both' ? 3 : 0);
    }
});

test('a native pack with sound is cut at 32 stickers, the 65 files a pack zip holds', async () => {
    const h = packHarness();
    const items = Array.from({ length: 35 }, (_, i) => ({ name: `${i}.mp4`, data: Buffer.from(`v${i}`) }));
    const result = await sendStickerPack({ connection: {}, config: { ...config, packFormat: 'native' } }, 'chat', items, { name: 'P' }, h.steps);
    assert.equal(h.packs[0].stickers.length, 32);
    assert.equal(result.sent, 32);
    assert.match(h.texts.at(-1), /at most 32 stickers; 3 are not in it/);
});

test('videos are converted several at a time and still sent in order', async () => {
    let active = 0;
    let most = 0;
    const order = [];
    const steps = {
        makeSticker: async (cfg, { video, webp, ogg }) => {
            most = Math.max(most, ++active);
            const name = fs.readFileSync(video, 'utf8');
            // the first videos take the longest
            await new Promise((resolve) => setTimeout(resolve, 60 - Number(name) * 8));
            active--;
            if (name === '2') throw new UserError('bad video');
            fs.writeFileSync(webp, name);
            fs.writeFileSync(ogg, name);
            return { finalDuration: 1 };
        },
        sendSticker: async (connection, chat, { webpPath }) => { order.push(fs.readFileSync(webpPath, 'utf8')); },
        sendMessage: async () => {}
    };
    const items = ['0', '1', '2', '3', '4'].map((n) => ({ name: `${n}.mp4`, data: Buffer.from(n) }));
    const result = await sendStickerPack({ connection: {}, config: { ...config, packParallel: 3 } }, 'chat', items, { name: 'P' }, steps);
    assert.equal(most, 3);
    assert.deepEqual(order, ['0', '1', '3', '4']);
    assert.equal(result.sent, 4);
    assert.deepEqual(result.failed, [{ name: '2.mp4', reason: 'bad video' }]);
});

test('a timed-out pack waits for running conversions before deleting its folder, and starts no more', async () => {
    const controller = new AbortController();
    let started = 0;
    let finished = 0;
    const steps = {
        makeSticker: async (cfg, { webp, ogg }) => {
            started++;
            await new Promise((resolve) => setTimeout(resolve, 30));
            fs.writeFileSync(webp, 'w');
            fs.writeFileSync(ogg, 'o');
            finished++;
            controller.abort();
            return { finalDuration: 1 };
        },
        sendSticker: async () => {},
        sendMessage: async () => {}
    };
    const items = Array.from({ length: 6 }, (_, i) => ({ name: `${i}.mp4`, data: Buffer.from(`${i}`) }));
    const result = await sendStickerPack({ connection: {}, config: { ...config, packParallel: 2 }, signal: controller.signal }, 'chat', items, { name: 'P' }, steps);
    assert.equal(result.sent, 0);
    assert.equal(started, finished);
    assert.ok(started <= 2, `started ${started}`);
});
