'use strict';

/**
 * WhatsApp sticker metadata: a JSON object in the EXIF chunk of the WebP.
 *
 * Packs with sound rely on it. Every sticker of such a pack names its sound with
 * `"sound-sha256"` (base64 of the SHA-256 of the audio file), next to the pack id, name and publisher.
 */

const EXIF_FLAG = 0x08;

/**
 * The TIFF wrapper WhatsApp expects: big-endian, one entry with tag 0x5741 ("WA") holding the JSON.
 *
 * @param {object} metadata
 * @returns {Buffer}
 */
function encodeExif(metadata) {
    const json = Buffer.from(JSON.stringify(metadata), 'utf8');
    const header = Buffer.from([
        0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x57, 0x41, 0x00, 0x07,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16
    ]);
    header.writeUInt32BE(json.length, 14);
    return Buffer.concat([header, json]);
}

/** @param {string} fourcc @param {Buffer} payload */
function chunk(fourcc, payload) {
    const header = Buffer.alloc(8);
    header.write(fourcc, 0, 'latin1');
    header.writeUInt32LE(payload.length, 4);
    return Buffer.concat([header, payload, Buffer.alloc(payload.length % 2)]);
}

/**
 * Returns a copy of an extended WebP (one with a `VP8X` chunk, as every animated WebP is) carrying
 * `metadata` as its EXIF chunk. An existing EXIF chunk is replaced.
 *
 * @param {Buffer} webp
 * @param {object} metadata
 * @returns {Buffer}
 */
function setStickerMetadata(webp, metadata) {
    if (webp.length < 30 || webp.toString('latin1', 0, 4) !== 'RIFF' || webp.toString('latin1', 8, 12) !== 'WEBP' ||
        webp.toString('latin1', 12, 16) !== 'VP8X') {
        throw new Error('the sticker is not an extended WebP');
    }
    const kept = [];
    for (let offset = 12; offset + 8 <= webp.length;) {
        const size = webp.readUInt32LE(offset + 4);
        const end = Math.min(webp.length, offset + 8 + size + (size % 2));
        if (webp.toString('latin1', offset, offset + 4) !== 'EXIF') kept.push(Buffer.from(webp.subarray(offset, end)));
        offset = end;
    }
    kept[0][8] |= EXIF_FLAG;

    const body = Buffer.concat([Buffer.from('WEBP'), ...kept, chunk('EXIF', encodeExif(metadata))]);
    return chunk('RIFF', body);
}

module.exports = { EXIF_FLAG, encodeExif, setStickerMetadata };
