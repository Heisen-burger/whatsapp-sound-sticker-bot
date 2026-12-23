'use strict';

/**
 * Cache of converted videos.
 *
 * Converting a video (animated WebP + Opus audio) is the slow part of a pack. For packs the owner
 * supplies (the packs folder and `send` jobs) the result is kept on disk and reused the next time
 * the same video is converted with the same settings, so sending a pack again costs no FFmpeg time.
 *
 * - The key is the SHA-256 of the video bytes plus a short hash of the settings that change the output
 *   (length, frame limit, audio bitrate and lead, size limit). Change one of them and the video is converted again.
 * - Only converted files are kept, never the original video.
 * - Packs received in a chat are not cached: they come from other people.
 * - The folder is trimmed to `maxBytes`, oldest files first; a file is touched when it is reused.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { log } = require('./logger');

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** @param {string} file */
function hashFile(file) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        fs.createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex'))).on('error', reject);
    });
}

/**
 * @param {object} options
 * @param {string} options.dir
 * @param {number} options.maxBytes
 * @param {object} options.settings Anything that changes the converted output.
 */
function createConversionCache({ dir, maxBytes, settings }) {
    const settingsKey = sha256Hex(JSON.stringify(settings)).slice(0, 8);
    const at = (key, suffix) => path.join(dir, `${key}${suffix}`);
    const exists = (...files) => files.every((file) => fs.existsSync(file));

    /** Writes through a temporary name so a crash never leaves a half-written entry. */
    function put(target, source) {
        // Unique per write: two identical videos of a pack can be stored at the same time.
        const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        if (Buffer.isBuffer(source)) fs.writeFileSync(tmp, source); else fs.copyFileSync(source, tmp);
        fs.renameSync(tmp, target);
    }

    function touch(...files) {
        const now = new Date();
        for (const file of files) { try { fs.utimesSync(file, now, now); } catch { /* trimmed meanwhile */ } }
    }

    function prune() {
        let files;
        try {
            files = fs.readdirSync(dir).map((name) => {
                const stat = fs.statSync(path.join(dir, name));
                return { file: path.join(dir, name), size: stat.size, mtime: stat.mtimeMs };
            });
        } catch { return; }
        let total = files.reduce((sum, entry) => sum + entry.size, 0);
        for (const entry of files.sort((a, b) => a.mtime - b.mtime)) {
            if (total <= maxBytes) break;
            fs.rmSync(entry.file, { force: true });
            total -= entry.size;
        }
    }

    return {
        /**
         * @param {{ file?: string, data?: Uint8Array }} item
         * @returns {Promise<string>}
         */
        async keyFor(item) {
            const hash = item.file ? await hashFile(item.file) : sha256Hex(/** @type {Uint8Array} */ (item.data));
            return `${hash.slice(0, 40)}-${settingsKey}`;
        },

        /**
         * Copies the cached sticker and audio to `webp` / `ogg`.
         *
         * @returns {{ finalDuration: number } | null}
         */
        restore(key, { webp, ogg }) {
            const files = [at(key, '.webp'), at(key, '.ogg'), at(key, '.json')];
            if (!exists(...files)) return null;
            try {
                const { finalDuration } = JSON.parse(fs.readFileSync(files[2], 'utf8'));
                if (!(finalDuration > 0)) return null;
                fs.copyFileSync(files[0], webp);
                fs.copyFileSync(files[1], ogg);
                touch(...files);
                return { finalDuration };
            } catch {
                return null;
            }
        },

        store(key, { webp, ogg, finalDuration }) {
            try {
                fs.mkdirSync(dir, { recursive: true });
                put(at(key, '.webp'), webp);
                put(at(key, '.ogg'), ogg);
                put(at(key, '.json'), Buffer.from(JSON.stringify({ finalDuration })));
                prune();
            } catch (error) {
                log('ERR', `could not cache a converted video: ${error.message}`);
            }
        },

        /** @returns {{ trayPng: Buffer, thumbnailJpg: Buffer } | null} */
        restoreTray(key) {
            const files = [at(key, '.tray.png'), at(key, '.thumb.jpg')];
            if (!exists(...files)) return null;
            touch(...files);
            return { trayPng: fs.readFileSync(files[0]), thumbnailJpg: fs.readFileSync(files[1]) };
        },

        storeTray(key, { trayPng, thumbnailJpg }) {
            try {
                fs.mkdirSync(dir, { recursive: true });
                put(at(key, '.tray.png'), trayPng);
                put(at(key, '.thumb.jpg'), thumbnailJpg);
            } catch (error) {
                log('ERR', `could not cache the pack icon: ${error.message}`);
            }
        },

        prune
    };
}

/**
 * The cache described by `config`, or `null` when it is switched off.
 *
 * @param {{ cache?: boolean, cacheDir: string, cacheMaxBytes: number, maxSeconds: number, maxFrames: number,
 *   maxStickerBytes: number, audioKbps: number, audioLeadMs: number, stickerFps?: number }} config
 */
function cacheFor(config) {
    if (!config.cache) return null;
    return createConversionCache({
        dir: config.cacheDir,
        maxBytes: config.cacheMaxBytes,
        settings: {
            maxSeconds: config.maxSeconds, maxFrames: config.maxFrames, maxStickerBytes: config.maxStickerBytes,
            stickerFps: config.stickerFps,
            audioKbps: config.audioKbps, audioLeadMs: config.audioLeadMs
        }
    });
}

module.exports = { createConversionCache, cacheFor };
