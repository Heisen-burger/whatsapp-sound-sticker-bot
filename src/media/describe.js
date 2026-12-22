'use strict';

/**
 * One-line descriptions of the files inside a sticker pack, for the debug view: comparing the files
 * of a pack with sound against ours needs what is inside them, not only their names and sizes.
 */

const { parseWebp } = require('./webp');

const MAX_TEXT = 600;

/** Text of a metadata block with control bytes shown as dots. */
const printable = (bytes) => bytes.toString('utf8').replace(/[\u0000-\u001f\u007f\ufffd]+/g, '.').slice(0, MAX_TEXT);

/**
 * RIFF chunks of a WebP (repeated frames are counted), size, frames, duration and the metadata text.
 *
 * @param {Uint8Array} data
 * @returns {string}
 */
function describeWebp(data) {
    const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const chunks = new Map();
    const texts = [];
    for (let offset = 12; offset + 8 <= buffer.length;) {
        const fourcc = buffer.toString('latin1', offset, offset + 4);
        const size = buffer.readUInt32LE(offset + 4);
        chunks.set(fourcc, (chunks.get(fourcc) || 0) + 1);
        // Everything but the image data is metadata worth reading.
        if (!['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP'].includes(fourcc)) {
            texts.push(`${fourcc.trim()}(${size}): ${printable(buffer.subarray(offset + 8, offset + 8 + size))}`);
        }
        offset += 8 + size + (size % 2);
    }
    const info = parseWebp(buffer);
    return `chunks=${[...chunks].map(([name, count]) => `${name.trim()}${count > 1 ? `x${count}` : ''}`).join(',')}` +
        (info ? ` | ${info.width}x${info.height} frames=${info.frames} duration=${info.duration.toFixed(2)}s` : '') +
        (texts.length ? ` | ${texts.join(' | ')}` : '');
}

/**
 * Channels, rates, duration and tags of an Ogg/Opus file.
 *
 * @param {Uint8Array} data
 * @returns {string}
 */
function describeOpus(data) {
    const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const head = buffer.indexOf('OpusHead');
    if (head < 0 || head + 19 > buffer.length) return 'no OpusHead';
    const preSkip = buffer.readUInt16LE(head + 10);
    const parts = [
        `channels=${buffer[head + 9]}`, `preSkip=${preSkip}`, `inputRate=${buffer.readUInt32LE(head + 12)}`,
        `gain=${buffer.readInt16LE(head + 16)}`, `mapping=${buffer[head + 18]}`
    ];

    // The granule position of the last page counts 48 kHz samples.
    const last = buffer.lastIndexOf('OggS');
    if (last >= 0 && last + 14 <= buffer.length) {
        parts.push(`duration=${(Math.max(0, Number(buffer.readBigInt64LE(last + 6)) - preSkip) / 48000).toFixed(2)}s`);
    }
    let pages = 0;
    for (let at = buffer.indexOf('OggS'); at >= 0; at = buffer.indexOf('OggS', at + 4)) pages++;
    parts.push(`pages=${pages}`);

    const tags = buffer.indexOf('OpusTags');
    if (tags >= 0 && tags + 12 <= buffer.length) {
        let at = tags + 8;
        const read = () => {
            const length = buffer.readUInt32LE(at);
            const text = printable(buffer.subarray(at + 4, at + 4 + length));
            at += 4 + length;
            return text;
        };
        try {
            parts.push(`vendor=${read()}`);
            const count = Math.min(buffer.readUInt32LE(at), 20);
            at += 4;
            const comments = [];
            for (let i = 0; i < count; i++) comments.push(read());
            if (comments.length) parts.push(`tags=${comments.join('; ')}`);
        } catch { /* truncated tags */ }
    }
    return parts.join(' ');
}

/**
 * @param {string} name
 * @param {Uint8Array} data
 * @returns {string} Empty when there is nothing to add for this kind of file.
 */
function describePackFile(name, data) {
    try {
        if (name.endsWith('.webp')) return describeWebp(data);
        if (name.endsWith('.opus')) return describeOpus(data);
        if (name.endsWith('.png') && data.length >= 24) {
            const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
            return `${buffer.readUInt32BE(16)}x${buffer.readUInt32BE(20)}`;
        }
    } catch (error) {
        return `could not describe: ${error.message}`;
    }
    return '';
}

module.exports = { describeWebp, describeOpus, describePackFile };
