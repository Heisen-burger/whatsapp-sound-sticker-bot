'use strict';

/**
 * Debug tooling (`DEBUG=1`) to study sound stickers sent by other apps.
 *
 * A hook on `proto.Message.decode` reads every incoming message in raw form
 * before Baileys drops unknown fields. For each incoming sticker it records the
 * embedded audio metadata; when the sticker message is later delivered through
 * `messages.upsert`, {@link analyzeIncomingSticker} downloads the animation and
 * logs audio length, animation length and the largest values seen so far, which
 * helps finding the limits WhatsApp clients accept.
 */

const { downloadMediaMessage, downloadContentFromMessage } = require('@whiskeysockets/baileys');
const crypto = require('node:crypto');
const { unzipSync } = require('fflate');
const { registerPackMediaTypes } = require('./sticker-pack');
const { describePackFile } = require('../media/describe');
const pino = require('pino');
const { log, dump, formatKb } = require('../logger');
const { runStep } = require('../retry');
const { parseWebp } = require('../media/webp');
const { parseRawFields, findBytesField, findVarint, describeRawFields } = require('../protobuf');
const { STICKER_AUDIO_FIELD } = require('../sticker-audio-patch');

/** Field numbers inside `Message`, `StickerMessage`, `VideoMessage` and `AudioMessage`. */
const FIELDS = Object.freeze({
    MESSAGE_VIDEO: 9, MESSAGE_STICKER: 26, MESSAGE_STICKER_PACK: 86,
    STICKER_SHA256: 2, VIDEO_CAPTION: 7,
    AUDIO_LENGTH: 4, AUDIO_SECONDS: 5, AUDIO_PTT: 6
});

/** Audio references (pack sticker field 8) of incoming packs, by pack id. @type {Map<string, Array<{ sticker: string, audio: string, hashHex: string, mimetype: string }>>} */
const incomingPackAudio = new Map();

/** @type {Map<string, { seconds: number | null, bytes: number | null, ptt: number | null }>} */
const incomingAudio = new Map();
const largestSeen = { audioSeconds: 0, animationSeconds: 0 };

/**
 * Extracts the embedded audio metadata from a raw `StickerMessage`.
 *
 * @param {Buffer} rawSticker
 * @returns {{ key: string, audio: { seconds: number | null, bytes: number | null, ptt: number | null } } | null}
 */
function readStickerAudio(rawSticker) {
    const fields = parseRawFields(rawSticker);
    const sha = findBytesField(fields, FIELDS.STICKER_SHA256);
    const audio = findBytesField(fields, STICKER_AUDIO_FIELD);
    if (!sha || !audio) return null;
    const audioFields = parseRawFields(/** @type {Buffer} */ (audio.payload));
    return {
        key: Buffer.from(/** @type {Buffer} */ (sha.payload)).toString('base64'),
        audio: {
            seconds: findVarint(audioFields, FIELDS.AUDIO_SECONDS),
            bytes: findVarint(audioFields, FIELDS.AUDIO_LENGTH),
            ptt: findVarint(audioFields, FIELDS.AUDIO_PTT)
        }
    };
}

/**
 * Looks for a sticker pack (field 86) at any depth of a raw message. WhatsApp wraps content for
 * forwarded, disappearing and own-device messages, so the pack is rarely at the top level.
 * Meant for the debug view only: a payload counts as a pack when it carries the id (1) and name (2) strings.
 *
 * @param {Buffer} buffer
 * @param {number} [depth]
 * @returns {Buffer | null}
 */
function findPackPayload(buffer, depth = 0) {
    let fields;
    try { fields = parseRawFields(buffer); } catch { return null; }
    for (const field of fields) {
        if (field.type !== 'bytes') continue;
        const payload = /** @type {Buffer} */ (field.payload);
        if (field.field === FIELDS.MESSAGE_STICKER_PACK) {
            try {
                const inner = parseRawFields(payload);
                if (findBytesField(inner, 1) && findBytesField(inner, 2)) return payload;
            } catch { /* not a pack */ }
        }
        if (depth < 4 && payload.length > 8) {
            const found = findPackPayload(payload, depth + 1);
            if (found) return found;
        }
    }
    return null;
}

/**
 * Reads the audio references that Baileys drops: field 8 of every sticker of a raw pack.
 * Pure function.
 *
 * @param {Buffer} rawPack Raw `StickerPackMessage`.
 * @returns {{ id: string, refs: Array<{ sticker: string, audio: string, hashHex: string, mimetype: string }> }}
 */
function readPackAudioRefs(rawPack) {
    const fields = parseRawFields(rawPack);
    const text = (list, number) => {
        const field = findBytesField(list, number);
        return field ? /** @type {Buffer} */ (field.payload).toString('utf8') : '';
    };
    const refs = [];
    for (const entry of fields.filter((field) => field.field === 4 && field.type === 'bytes')) {
        const sticker = parseRawFields(/** @type {Buffer} */ (entry.payload));
        const audio = findBytesField(sticker, 8);
        if (!audio) continue;
        const ref = parseRawFields(/** @type {Buffer} */ (audio.payload));
        const hash = findBytesField(ref, 2);
        refs.push({
            sticker: text(sticker, 1),
            audio: text(ref, 1),
            hashHex: hash ? /** @type {Buffer} */ (hash.payload).toString('hex') : '',
            mimetype: text(ref, 3)
        });
    }
    return { id: text(fields, 1), refs };
}

/**
 * Wraps `proto.Message.decode` to dump incoming stickers and command videos.
 * The hook never throws: any inspection error is swallowed.
 *
 * A sticker pack found in a raw message is analysed from the raw bytes: Baileys can deliver such a
 * message with no `stickerPackMessage` at all, and the analysis must not depend on that.
 *
 * @param {any} proto
 * @param {string} command Only videos whose caption equals this are dumped.
 * @param {(pack: any) => void} [onPack] Called once per incoming pack with the decoded pack.
 */
function installDecodeInspector(proto, command, onPack = (pack) => { analyzeIncomingPack(null, pack); }) {
    const analysed = new Set();
    const originalDecode = proto.Message.decode;
    proto.Message.decode = function (reader, ...rest) {
        try {
            if (reader instanceof Uint8Array) {
                const buffer = Buffer.from(reader.buffer, reader.byteOffset, reader.byteLength);
                const pack = findPackPayload(buffer);
                if (pack) {
                    dump(`[RAW-IN] incoming sticker pack (every field, including the ones Baileys does not know):\n${describeRawFields(pack)}`);
                    const { id, refs } = readPackAudioRefs(pack);
                    if (id) incomingPackAudio.set(id, refs);
                    if (id && !analysed.has(id)) {
                        analysed.add(id);
                        if (analysed.size > 100) analysed.delete(analysed.values().next().value);
                        onPack(proto.Message.StickerPackMessage.decode(pack));
                    }
                }
                for (const field of parseRawFields(buffer)) {
                    if (field.type !== 'bytes') continue;
                    const payload = /** @type {Buffer} */ (field.payload);
                    if (field.field === FIELDS.MESSAGE_STICKER) {
                        dump(`[RAW-IN] incoming sticker:\n${describeRawFields(payload)}`);
                        const found = readStickerAudio(payload);
                        if (found) incomingAudio.set(found.key, found.audio);
                    } else if (field.field === FIELDS.MESSAGE_VIDEO) {
                        const caption = findBytesField(parseRawFields(payload), FIELDS.VIDEO_CAPTION);
                        if (caption && /** @type {Buffer} */ (caption.payload).toString('utf8').trim().toLowerCase() === command) {
                            dump(`[RAW-IN] incoming ${command} video:\n${describeRawFields(payload)}`);
                        }
                    }
                }
            }
        } catch { /* inspection must never break message decoding */ }
        return originalDecode.call(this, reader, ...rest);
    };
}

/**
 * Logs audio/animation details of an incoming sound sticker. Plain stickers are ignored.
 *
 * @param {any} sock
 * @param {any} message Full `WAMessage`.
 * @param {any} sticker Its `stickerMessage`.
 */
async function analyzeIncomingSticker(sock, message, sticker) {
    const key = Buffer.from(sticker.fileSha256).toString('base64');
    const audio = incomingAudio.get(key);
    if (!audio) return;
    incomingAudio.delete(key);

    let animation = null;
    try {
        const data = await runStep('download incoming sticker', () => downloadMediaMessage(message, 'buffer', {},
            { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }), { retries: 2 });
        animation = parseWebp(/** @type {Buffer} */ (data));
    } catch { /* already logged by runStep */ }

    if (audio.seconds) largestSeen.audioSeconds = Math.max(largestSeen.audioSeconds, audio.seconds);
    if (animation) largestSeen.animationSeconds = Math.max(largestSeen.animationSeconds, animation.duration);

    log('STICKER-IN', `with sound | audio=${audio.seconds ?? '?'}s (${audio.bytes ? formatKb(audio.bytes) : '?'}) | ` +
        `animation=${animation ? `${animation.duration.toFixed(1)}s, ${animation.frames} frames, ${animation.width}x${animation.height}` : '?'} | ` +
        `sticker=${formatKb(Number(sticker.fileLength || 0))} | ` +
        `LARGEST SEEN: audio=${largestSeen.audioSeconds}s animation=${largestSeen.animationSeconds.toFixed(1)}s`);
}

/**
 * Guesses what a file is from its first bytes. Used to spot audio inside a sticker pack zip.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function sniffFile(bytes) {
    const head = Buffer.from(bytes.subarray(0, 16));
    const ascii = (start, end) => head.subarray(start, end).toString('latin1');
    if (ascii(0, 4) === 'OggS') return 'audio/ogg';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
    if (ascii(0, 3) === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
    if (ascii(4, 8) === 'ftyp') return 'video-or-audio/mp4';
    if (head[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png';
    if (head[0] === 0xff && head[1] === 0xd8) return 'image/jpeg';
    if (ascii(0, 2) === 'PK') return 'zip';
    return 'unknown';
}

/**
 * Logs what an incoming sticker pack contains: its fields and every file in its zip with the
 * detected type. Run with `DEBUG=1` and forward a pack that has sound to the bot to see where
 * the sound is stored. Never throws.
 *
 * @param {any} message Full `WAMessage`.
 * @param {any} pack Its `stickerPackMessage`.
 */
async function analyzeIncomingPack(message, pack) {
    try {
        registerPackMediaTypes();
        const summary = {
            name: pack.name, publisher: pack.publisher, id: pack.stickerPackId, origin: pack.stickerPackOrigin,
            trayIconFileName: pack.trayIconFileName, zipBytes: Number(pack.fileLength || 0),
            stickers: (pack.stickers || []).map((s) => ({
                fileName: s.fileName, animated: s.isAnimated, lottie: s.isLottie, mimetype: s.mimetype, emojis: s.emojis
            }))
        };
        log('PACK-IN', JSON.stringify(summary));

        const chunks = [];
        const stream = await runStep('download incoming pack', () => downloadContentFromMessage(pack, 'sticker-pack'), { retries: 2 });
        for await (const chunk of stream) chunks.push(chunk);
        const files = unzipSync(new Uint8Array(Buffer.concat(chunks)));
        for (const [name, data] of Object.entries(files)) {
            log('PACK-IN', `zip entry ${name} | ${formatKb(data.length)} | ${sniffFile(data)} | ${describePackFile(name, data)}`);
        }
        for (const ref of incomingPackAudio.get(pack.stickerPackId) || []) {
            const file = files[ref.audio];
            const digest = file ? crypto.createHash('sha256').update(file).digest() : null;
            log('PACK-IN', `audio of ${ref.sticker}: file=${ref.audio} (${file ? `in the zip, ${formatKb(file.length)}, ${sniffFile(file)}` : 'NOT in the zip'}) | ` +
                `hash=${ref.hashHex} | sha256(file)=${digest ? (digest.toString('hex') === ref.hashHex ? 'same as hash' : 'different from hash') : '?'} | ` +
                `file name=base64(hash)? ${digest && ref.audio.startsWith(Buffer.from(ref.hashHex, 'hex').toString('base64')) ? 'yes' : 'no'} | ${ref.mimetype}`);
        }
        incomingPackAudio.delete(pack.stickerPackId);
    } catch (error) {
        log('ERR', `analysing incoming sticker pack ${message?.key?.id ?? '?'}: ${error && error.message ? error.message : error}`);
    }
}

module.exports = {
    installDecodeInspector, analyzeIncomingSticker, analyzeIncomingPack, findPackPayload, readPackAudioRefs, sniffFile, readStickerAudio
};
