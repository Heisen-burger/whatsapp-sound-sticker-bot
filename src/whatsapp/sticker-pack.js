'use strict';

/**
 * Native WhatsApp sticker packs (EXPERIMENTAL).
 *
 * A pack is one `stickerPackMessage`: a zip with the stickers and a tray icon, encrypted
 * and uploaded like any other media, plus an encrypted thumbnail. Baileys defines the
 * protobuf message but has no media type for it, so this module registers the two
 * missing types (upload path and key-derivation name) and encrypts the zip itself.
 *
 * Nothing here could be checked against a real account while writing it: the media
 * types and key names come from third-party protocol notes. WhatsApp drops a
 * message it does not accept without an error, so a pack that never shows up is the
 * signal that a detail is wrong. Sound is carried as `<name>.opus` files in the zip, described by
 * field 8 of each pack sticker (see `pack-audio-patch.js`), a layout read from a pack with sound.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const baileys = require('@whiskeysockets/baileys');
const { zipSync } = require('fflate');
const { runFfmpeg } = require('../media/ffmpeg');
const { runStep } = require('../retry');
const { describeRawFields } = require('../protobuf');
const { log, dump } = require('../logger');
const { attachPackAudio, installPackAudioPatch } = require('../pack-audio-patch');
const { describePackFile } = require('../media/describe');
const { setStickerMetadata } = require('../media/webp-exif');

const { proto, generateWAMessageFromContent } = baileys;

const PACK_TYPE = 'sticker-pack';
const THUMBNAIL_TYPE = 'thumbnail-sticker-pack';
const UPLOAD_STEP = Object.freeze({ retries: 2, timeoutMs: 120_000 });
const SEND_STEP = Object.freeze({ retries: 2, timeoutMs: 30_000 });
const CONNECTION_WAIT_MS = 60_000;

/** A pack zip holds at most 65 files in the WhatsApp client, tray icon included (third-party protocol notes). */
const MAX_ZIP_ENTRIES = 65;

const TRAY_SIZE = 96;
const THUMBNAIL_SIZE = 252;

const sha256 = (data) => crypto.createHash('sha256').update(data).digest();

/**
 * Teaches Baileys the upload path and the key-derivation name of the two pack media
 * types (`WhatsApp Sticker Pack Keys`, `WhatsApp Sticker Pack Thumbnail Keys`). Safe to call twice.
 */
function registerPackMediaTypes() {
    baileys.MEDIA_PATH_MAP[PACK_TYPE] = '/mms/sticker-pack';
    baileys.MEDIA_PATH_MAP[THUMBNAIL_TYPE] = '/mms/thumbnail-sticker-pack';
    baileys.MEDIA_HKDF_KEY_MAPPING[PACK_TYPE] = 'Sticker Pack';
    baileys.MEDIA_HKDF_KEY_MAPPING[THUMBNAIL_TYPE] = 'Sticker Pack Thumbnail';
}

/**
 * Encrypts `plain` the way WhatsApp media is encrypted: AES-256-CBC with keys derived from
 * `mediaKey`, followed by the first 10 bytes of an HMAC-SHA256 over the IV and the ciphertext.
 *
 * @param {Buffer} plain
 * @param {Buffer} mediaKey 32 random bytes.
 * @param {string} mediaType Selects the key-derivation name.
 * @returns {Promise<{ enc: Buffer, fileSha256: Buffer, fileEncSha256: Buffer }>}
 */
async function encryptMedia(plain, mediaKey, mediaType) {
    const { cipherKey, iv, macKey } = await baileys.getMediaKeys(mediaKey, mediaType);
    const cipher = crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    const mac = crypto.createHmac('sha256', macKey).update(iv).update(body).digest().subarray(0, 10);
    const enc = Buffer.concat([body, mac]);
    return { enc, fileSha256: sha256(plain), fileEncSha256: sha256(enc) };
}

/**
 * @typedef {object} PackSticker
 * @property {string} name Shown to the person (log and summary only).
 * @property {Buffer} webp Animated WebP.
 * @property {Buffer} [ogg] Its sound (Ogg/Opus). When present the sound travels in the pack, like in the packs seen in channels.
 */

/**
 * Zip with every sticker, the tray icon and the sounds, named like the pack with sound seen in a channel:
 * stickers `NN_<URL-encoded base64 SHA-256>.webp`, sounds `<base64 SHA-256, "/" written as "-">.opus`.
 * The same video twice becomes one sticker; equal images with different sounds stay apart.
 *
 * A sticker with sound also names it in its EXIF metadata (`sound-sha256`): that is what links the
 * two on the recipient's phone.
 *
 * @param {PackSticker[]} stickers
 * @param {Buffer} trayPng
 * @param {{ id: string, name: string, publisher: string }} [pack] Written in the metadata of stickers with sound.
 * @returns {{ zip: Buffer, entries: Array<{ fileName: string, audioFileName?: string }>, trayFileName: string }}
 */
function buildPackZip(stickers, trayPng, pack = { id: crypto.randomUUID(), name: 'Sticker pack', publisher: 'Sound Sticker Bot' }) {
    /** @type {Record<string, Uint8Array>} */
    const files = {};
    /** @type {Record<string, Uint8Array>} */
    const sounds = {};
    const seen = new Set();
    const entries = [];
    for (const sticker of stickers) {
        const audioHash = sticker.ogg ? sha256(sticker.ogg) : null;
        const webpHash = sha256(sticker.webp);
        const identity = `${webpHash.toString('hex')}:${audioHash ? audioHash.toString('hex') : ''}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        const webp = audioHash ? setStickerMetadata(sticker.webp, {
            'sticker-pack-id': pack.id,
            'sticker-pack-name': pack.name,
            'sticker-pack-publisher': pack.publisher,
            'sound-sha256': audioHash.toString('base64')
        }) : sticker.webp;
        const fileName = `${String(entries.length).padStart(2, '0')}_${encodeURIComponent(sha256(webp).toString('base64'))}.webp`;
        files[fileName] = new Uint8Array(webp);
        if (!audioHash) {
            entries.push({ fileName });
            continue;
        }
        const audioFileName = `${audioHash.toString('base64').replace(/\//g, '-')}.opus`;
        sounds[audioFileName] = new Uint8Array(/** @type {Buffer} */ (sticker.ogg));
        attachPackAudio(fileName, audioFileName, audioHash);
        entries.push({ fileName, audioFileName });
    }
    const trayFileName = `${sha256(trayPng).toString('hex').slice(0, 32)}.png`;
    files[trayFileName] = new Uint8Array(trayPng);
    Object.assign(files, sounds);
    // WebP, PNG and Opus are already compressed: store them.
    const zip = Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, data]) => [name, [data, { level: 0 }]]))));
    return { zip, entries, trayFileName };
}

/**
 * First frame of `video` as a square image, for the pack tray icon (PNG) and thumbnail (JPEG).
 *
 * @param {string} video
 * @param {string} dir Folder for the two files.
 * @returns {Promise<{ trayPng: Buffer, thumbnailJpg: Buffer }>}
 */
async function makeTrayImages(video, dir) {
    const square = (size) => `crop='min(iw,ih)':'min(iw,ih)',scale=${size}:${size}`;
    const tray = path.join(dir, 'tray.png');
    const thumbnail = path.join(dir, 'thumbnail.jpg');
    await runFfmpeg(['-i', video, '-frames:v', '1', '-vf', square(TRAY_SIZE), tray]);
    await runFfmpeg(['-i', video, '-frames:v', '1', '-vf', square(THUMBNAIL_SIZE), '-q:v', '4', thumbnail]);
    return { trayPng: fs.readFileSync(tray), thumbnailJpg: fs.readFileSync(thumbnail) };
}

/**
 * How many stickers fit in one pack: every sticker is one file, two with sound, plus the tray icon.
 *
 * @param {boolean} withSound
 */
const maxStickersPerPack = (withSound) => Math.floor((MAX_ZIP_ENTRIES - 1) / (withSound ? 2 : 1));

/**
 * Builds the `StickerPackMessage` fields for an already uploaded pack. Pure function.
 *
 * @param {object} p
 * @returns {any}
 */
function buildPackMessageFields({
    name, publisher, entries, trayFileName, trayPng, zip, packMedia, thumbnailMedia, thumbnailSize, id = crypto.randomUUID(), now = Date.now()
}) {
    return {
        stickerPackId: id,
        name,
        publisher,
        stickers: entries.map((entry) => ({
            fileName: entry.fileName, isAnimated: true, emojis: ['😀'], accessibilityLabel: '', isLottie: false, mimetype: 'image/webp'
        })),
        fileLength: zip.length,
        fileSha256: packMedia.fileSha256,
        fileEncSha256: packMedia.fileEncSha256,
        mediaKey: packMedia.mediaKey,
        directPath: packMedia.directPath,
        mediaKeyTimestamp: Math.floor(now / 1000),
        trayIconFileName: trayFileName,
        thumbnailDirectPath: thumbnailMedia.directPath,
        thumbnailSha256: thumbnailMedia.fileSha256,
        thumbnailEncSha256: thumbnailMedia.fileEncSha256,
        thumbnailHeight: thumbnailSize,
        thumbnailWidth: thumbnailSize,
        imageDataHash: sha256(trayPng).toString('hex'),
        stickerPackSize: zip.length,
        // The pack with sound seen in a channel was THIRD_PARTY; plain packs sent as USER_CREATED arrived fine.
        stickerPackOrigin: entries.some((entry) => entry.audioFileName)
            ? proto.Message.StickerPackMessage.StickerPackOrigin.THIRD_PARTY
            : proto.Message.StickerPackMessage.StickerPackOrigin.USER_CREATED
    };
}

/**
 * Encrypts `plain`, uploads it and returns what the message needs to point at it.
 *
 * @param {any} connection
 * @param {string} label Step name for the log.
 * @param {Buffer} plain
 * @param {string} mediaType
 * @param {Buffer} mediaKey
 * @param {string} dir Folder for the temporary encrypted file.
 */
async function uploadEncrypted(connection, label, plain, mediaType, mediaKey, dir) {
    const { enc, fileSha256, fileEncSha256 } = await encryptMedia(plain, mediaKey, mediaType);
    const file = path.join(dir, `${mediaType}.enc`);
    fs.writeFileSync(file, enc);
    try {
        const uploaded = await runStep(label, async () => {
            const sock = await connection.waitForOpen(CONNECTION_WAIT_MS);
            return sock.waUploadToServer(file, { mediaType, fileEncSha256B64: fileEncSha256.toString('base64'), timeoutMs: UPLOAD_STEP.timeoutMs });
        }, UPLOAD_STEP);
        if (!uploaded || !uploaded.directPath) throw new Error(`${label}: the upload returned no path`);
        return { mediaKey, fileSha256, fileEncSha256, directPath: uploaded.directPath };
    } finally {
        fs.rmSync(file, { force: true });
    }
}

/**
 * Uploads the pack and sends it to `chatJid` as one `stickerPackMessage`.
 *
 * @param {any} connection Connection with `waitForOpen` and `rememberSent`.
 * @param {string} chatJid
 * @param {object} pack
 * @param {string} pack.name
 * @param {string} pack.publisher
 * @param {PackSticker[]} pack.stickers
 * @param {Buffer} pack.trayPng
 * @param {Buffer} pack.thumbnailJpg
 * @param {string} pack.dir Existing folder for temporary files.
 * @param {any} [pack.quoted]
 * @param {boolean} [pack.debug] Log the pack zip entries and the raw outgoing message.
 * @returns {Promise<{ stickerPackId: string, stickers: number, zipBytes: number }>}
 */
async function sendNativePack(connection, chatJid, { name, publisher, stickers, trayPng, thumbnailJpg, dir, quoted, debug = false }) {
    registerPackMediaTypes();
    installPackAudioPatch(proto);
    const id = crypto.randomUUID();
    const { zip, entries, trayFileName } = buildPackZip(stickers, trayPng, { id, name, publisher });

    // The thumbnail has no key field of its own: it is encrypted with the pack's key under another key name.
    const mediaKey = crypto.randomBytes(32);
    const packMedia = await uploadEncrypted(connection, 'upload sticker pack', zip, PACK_TYPE, mediaKey, dir);
    const thumbnailMedia = await uploadEncrypted(connection, 'upload pack thumbnail', thumbnailJpg, THUMBNAIL_TYPE, mediaKey, dir);

    const fields = buildPackMessageFields({
        id, name, publisher, entries, trayFileName, trayPng, zip, packMedia, thumbnailMedia, thumbnailSize: THUMBNAIL_SIZE
    });
    const sock = await connection.waitForOpen(CONNECTION_WAIT_MS);
    const message = generateWAMessageFromContent(chatJid, { stickerPackMessage: fields }, { quoted, userJid: sock.user && sock.user.id });
    if (debug) {
        const { unzipSync } = require('fflate');
        for (const [entry, data] of Object.entries(unzipSync(new Uint8Array(zip)))) log('PACK-OUT', `zip entry ${entry} | ${data.length} bytes | ${describePackFile(entry, data)}`);
        dump(`[RAW-OUT] outgoing sticker pack:\n${describeRawFields(Buffer.from(proto.Message.encode(message.message).finish()).subarray(0))}`);
    }
    connection.rememberSent(message.key.id, message.message);
    await runStep('send sticker pack', async () => {
        const live = await connection.waitForOpen(CONNECTION_WAIT_MS);
        await live.relayMessage(chatJid, message.message, { messageId: message.key.id });
    }, SEND_STEP);
    return { stickerPackId: fields.stickerPackId, stickers: stickers.length, zipBytes: zip.length };
}

module.exports = {
    PACK_TYPE, THUMBNAIL_TYPE, registerPackMediaTypes, encryptMedia, buildPackZip, maxStickersPerPack, makeTrayImages, buildPackMessageFields, sendNativePack
};
