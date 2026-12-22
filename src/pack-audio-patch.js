'use strict';

/**
 * Sound inside sticker packs.
 *
 * A pack with sound (seen in WhatsApp channels) stores each sound in the pack zip as `<name>.opus`
 * and describes it in field 8 of the pack's `Sticker` entry:
 *
 *   field 1  string  file name of the audio inside the zip
 *   field 2  bytes   32-byte hash of the audio file (SHA-256)
 *   field 3  string  mimetype, `audio/ogg; codecs=opus`
 *
 * Baileys' schema has no field 8 there, so this module wraps `StickerPackMessage.Sticker.encode` and
 * appends it, looked up by the sticker's file name. Same approach as `sticker-audio-patch.js`.
 */

const { log } = require('./logger');
const { createTtlCache } = require('./ttl-cache');

const STICKER_AUDIO_FIELD = 8;
/** Protobuf tag of field 8, wire type 2 (length-delimited). */
const STICKER_AUDIO_TAG = (STICKER_AUDIO_FIELD << 3) | 2;
const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus';
const PATCHED = Symbol.for('sound-sticker-bot.pack-audio-patched');

/** Kept for an hour: WhatsApp can ask for a message to be encrypted and sent again. */
const pendingAudio = createTtlCache({ maxEntries: 500, ttlMs: 60 * 60 * 1000 });

/** @param {number} value */
function varint(value) {
    const bytes = [];
    let rest = value;
    while (rest > 0x7f) {
        bytes.push((rest & 0x7f) | 0x80);
        rest = Math.floor(rest / 128);
    }
    bytes.push(rest);
    return Buffer.from(bytes);
}

/** @param {number} tag @param {Buffer} payload */
const lengthDelimited = (tag, payload) => Buffer.concat([Buffer.from([tag]), varint(payload.length), payload]);

/**
 * Encodes the audio description of one pack sticker.
 *
 * @param {string} audioFileName Name of the audio inside the zip.
 * @param {Buffer} audioSha256 32-byte SHA-256 of the audio file.
 * @returns {Buffer}
 */
function encodeAudioRef(audioFileName, audioSha256) {
    return Buffer.concat([
        lengthDelimited(0x0a, Buffer.from(audioFileName, 'utf8')),
        lengthDelimited(0x12, audioSha256),
        lengthDelimited(0x1a, Buffer.from(AUDIO_MIMETYPE, 'utf8'))
    ]);
}

/**
 * Registers the audio of the pack sticker stored under `stickerFileName`.
 *
 * @param {string} stickerFileName
 * @param {string} audioFileName
 * @param {Buffer} audioSha256
 */
function attachPackAudio(stickerFileName, audioFileName, audioSha256) {
    pendingAudio.set(stickerFileName, encodeAudioRef(audioFileName, audioSha256));
}

/**
 * Wraps `proto.Message.StickerPackMessage.Sticker.encode`. Safe to call more than once.
 *
 * @param {any} proto The `proto` namespace exported by Baileys.
 */
function installPackAudioPatch(proto) {
    const Sticker = proto.Message.StickerPackMessage.Sticker;
    if (Sticker.encode[PATCHED]) return;

    const originalEncode = Sticker.encode;
    const patchedEncode = function (message, writer) {
        const result = originalEncode.call(this, message, writer);
        try {
            const audio = message && message.fileName ? pendingAudio.get(message.fileName) : undefined;
            if (audio) result.uint32(STICKER_AUDIO_TAG).bytes(audio);
        } catch (error) {
            log('ERR', `could not embed the audio in a pack sticker: ${error.message}`);
        }
        return result;
    };
    patchedEncode[PATCHED] = true;
    Sticker.encode = patchedEncode;
}

module.exports = { STICKER_AUDIO_FIELD, AUDIO_MIMETYPE, encodeAudioRef, attachPackAudio, installPackAudioPatch };
