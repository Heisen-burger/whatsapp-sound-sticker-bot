'use strict';

/**
 * Reading videos out of a zip archive.
 *
 * Archives come from strangers, so the reader treats them as hostile:
 * - sizes are checked from the central directory before anything is inflated,
 *   which stops zip bombs;
 * - entry names are never used as file paths (callers get the bare name for
 *   messages only);
 * - folders, macOS metadata, hidden files and anything that is not a video are skipped.
 */

const path = require('node:path');
const { unzipSync } = require('fflate');
const { UserError } = require('./errors');

const VIDEO_EXTENSIONS = Object.freeze(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi', '.3gp', '.mpg', '.mpeg']);

/** @param {string} name */
const extensionOf = (name) => path.extname(name).toLowerCase();

/** @param {string} name */
const isVideoName = (name) => VIDEO_EXTENSIONS.includes(extensionOf(name));

/** @param {string} name */
const isZipName = (name) => extensionOf(name) === '.zip';

/**
 * Whether a WhatsApp `documentMessage` is a zip file. Phones disagree on the
 * mimetype (`application/zip`, `application/x-zip-compressed`, sometimes
 * `application/octet-stream`), so the file name counts too.
 *
 * @param {{ fileName?: string | null, mimetype?: string | null } | null | undefined} document
 */
function isZipDocument(document) {
    if (!document) return false;
    return isZipName(document.fileName || '') || /zip/i.test(document.mimetype || '');
}

/**
 * @typedef {object} ZipVideo
 * @property {string} name Bare file name, for messages.
 * @property {Uint8Array} data Decompressed bytes.
 */

/**
 * Extracts the videos of a zip, sorted by name (numbers compare as numbers, so
 * `2.mp4` comes before `10.mp4`).
 *
 * @param {Uint8Array} buffer
 * @param {{ maxEntries: number, maxUncompressedBytes: number }} limits
 * @returns {{ videos: ZipVideo[], ignored: number, truncated: number }}
 *          `ignored`: entries that are not videos; `truncated`: videos beyond `maxEntries`.
 */
function extractVideos(buffer, { maxEntries, maxUncompressedBytes }) {
    let ignored = 0;
    let truncated = 0;
    let total = 0;
    let accepted = 0;

    let files;
    try {
        files = unzipSync(buffer, {
            filter: (entry) => {
                const name = entry.name.replace(/\\/g, '/');
                if (name.endsWith('/')) return false;
                const base = name.split('/').pop() || '';
                if (name.startsWith('__MACOSX/') || base.startsWith('.') || !isVideoName(base) || entry.originalSize === 0) {
                    ignored++;
                    return false;
                }
                if (accepted >= maxEntries) {
                    truncated++;
                    return false;
                }
                // A stored entry is copied for `size` bytes whatever `originalSize` claims, and several
                // entries can point at the same data: count the larger of the two numbers.
                if (entry.compression === 0 && entry.size !== entry.originalSize) {
                    throw new UserError('Sorry, I could not open that zip file. It may be damaged or password protected.');
                }
                total += Math.max(entry.size, entry.originalSize);
                if (total > maxUncompressedBytes) {
                    throw new UserError(`The videos inside that zip are too big (limit ${Math.round(maxUncompressedBytes / 1048576)} MB unzipped).`);
                }
                accepted++;
                return true;
            }
        });
    } catch (error) {
        if (error instanceof UserError) throw error;
        throw new UserError('Sorry, I could not open that zip file. It may be damaged or password protected.');
    }

    const held = Object.values(files).reduce((sum, data) => sum + data.length, 0);
    if (held > maxUncompressedBytes) {
        throw new UserError(`The videos inside that zip are too big (limit ${Math.round(maxUncompressedBytes / 1048576)} MB unzipped).`);
    }

    const videos = Object.entries(files)
        .map(([name, data]) => ({ name: name.replace(/\\/g, '/').split('/').pop(), data }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    return { videos, ignored, truncated };
}

module.exports = { VIDEO_EXTENSIONS, extensionOf, isVideoName, isZipName, isZipDocument, extractVideos };
