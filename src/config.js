'use strict';

/**
 * Runtime configuration.
 *
 * Every setting is read from environment variables. When a `.env` file exists
 * in the working directory it is loaded first; variables already present in the
 * real environment take precedence over the file.
 */

const fs = require('node:fs');
const path = require('node:path');

/** WhatsApp's documented limit for animated stickers; MAX_STICKER_KB overrides it. */
const MAX_STICKER_BYTES = 500 * 1024;

const MB = 1024 * 1024;

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

/**
 * Loads `KEY=value` pairs from a `.env` file into `process.env` if the file exists.
 *
 * @param {string} [file] Path to the env file. Defaults to `./.env`.
 * @returns {boolean} `true` when a file was found and loaded.
 */
function loadEnvFile(file = path.join(process.cwd(), '.env')) {
    if (!fs.existsSync(file) || typeof process.loadEnvFile !== 'function') return false;
    process.loadEnvFile(file);
    return true;
}

/**
 * Parses a numeric variable.
 *
 * @param {string | undefined} raw Raw value from the environment.
 * @param {number} fallback Value used when `raw` is missing or not a finite number.
 * @param {{ min?: number, max?: number }} [limits] Inclusive bounds applied to the result.
 * @returns {number}
 */
function parseNumber(raw, fallback, { min = -Infinity, max = Infinity } = {}) {
    const value = raw === undefined || String(raw).trim() === '' ? NaN : Number(raw);
    const result = Number.isFinite(value) ? value : fallback;
    return Math.min(max, Math.max(min, result));
}

/**
 * Parses a boolean variable. Accepts 1/0, true/false, yes/no and on/off.
 *
 * @param {string | undefined} raw Raw value from the environment.
 * @param {boolean} fallback Value used when `raw` is missing or unrecognised.
 * @returns {boolean}
 */
function parseFlag(raw, fallback) {
    if (raw === undefined) return fallback;
    const normalized = String(raw).trim().toLowerCase();
    if (TRUE_VALUES.has(normalized)) return true;
    if (FALSE_VALUES.has(normalized)) return false;
    return fallback;
}

/**
 * Builds the immutable configuration object used by the whole bot.
 *
 * @param {NodeJS.ProcessEnv} [env] Source of the variables (injectable for tests).
 * @param {string} [cwd] Base directory for relative folders.
 */
function loadConfig(env = process.env, cwd = process.cwd()) {
    const debug = parseFlag(env.DEBUG, false);

    return Object.freeze({
        command: (env.COMMAND || '!a').trim().toLowerCase(),
        testCommand: (env.TEST_COMMAND || '!t').trim().toLowerCase(),
        listCommand: (env.LIST_COMMAND || '!list-packs').trim().toLowerCase(),

        maxSeconds: parseNumber(env.MAX_SECONDS, 25, { min: 1, max: 60 }),
        maxFrames: parseNumber(env.MAX_FRAMES, 250, { min: 30, max: 1000 }),
        stickerFps: Math.round(parseNumber(env.STICKER_FPS, 0, { min: 0, max: 30 })),
        maxStickerBytes: parseNumber(env.MAX_STICKER_KB, MAX_STICKER_BYTES / 1024, { min: 100, max: 1024 }) * 1024,

        maxZipBytes: parseNumber(env.MAX_ZIP_MB, 50, { min: 1, max: 500 }) * MB,
        maxZipUncompressedBytes: parseNumber(env.MAX_ZIP_UNCOMPRESSED_MB, 300, { min: 10, max: 2000 }) * MB,
        maxPackStickers: parseNumber(env.MAX_PACK_STICKERS, 30, { min: 1, max: 200 }),
        packSendDelayMs: parseNumber(env.PACK_SEND_DELAY_MS, 1500, { min: 0, max: 30_000 }),
        packParallel: parseNumber(env.PACK_PARALLEL, 3, { min: 1, max: 8 }),
        maxPacksPerRequest: parseNumber(env.MAX_PACKS_PER_REQUEST, 5, { min: 1, max: 30 }),
        packGapMs: parseNumber(env.PACK_GAP_SECONDS, 30, { min: 0, max: 600 }) * 1000,
        packJobTimeoutMs: parseNumber(env.PACK_JOB_TIMEOUT_SECONDS, 1800, { min: 60 }) * 1000,

        packFormat: ['stickers', 'native', 'both'].includes(String(env.PACK_FORMAT || '').trim().toLowerCase())
            ? String(env.PACK_FORMAT).trim().toLowerCase() : 'stickers',
        packNativeAudio: parseFlag(env.PACK_NATIVE_AUDIO, true),
        packPublisher: (env.PACK_PUBLISHER || 'Sound Sticker Bot').trim().slice(0, 128),
        cache: parseFlag(env.CONVERSION_CACHE, true),
        cacheDir: path.resolve(cwd, env.CACHE_DIR || 'cache'),
        cacheMaxBytes: parseNumber(env.CACHE_MAX_MB, 500, { min: 10 }) * MB,
        packsDir: path.resolve(cwd, env.PACKS_DIR || 'packs'),
        packsAnyone: parseFlag(env.PACKS_ANYONE, true),

        outboxDir: path.resolve(cwd, env.OUTBOX_DIR || 'outbox'),
        outbox: parseFlag(env.OUTBOX, true),
        outboxPollMs: parseNumber(env.OUTBOX_POLL_SECONDS, 2, { min: 1, max: 60 }) * 1000,

        audioKbps: parseNumber(env.AUDIO_KBPS, 32, { min: 8, max: 128 }),
        audioLeadMs: parseNumber(env.AUDIO_LEAD_MS, 100, { min: 0, max: 2000 }),

        maxParallelJobs: parseNumber(env.MAX_PARALLEL_JOBS, 2, { min: 1, max: 16 }),
        maxMessageAgeSeconds: parseNumber(env.MAX_MESSAGE_AGE_SECONDS, 600, { min: 30 }),
        catchUpOnStart: parseFlag(env.CATCH_UP_ON_START, false),
        jobTimeoutMs: parseNumber(env.JOB_TIMEOUT_SECONDS, 300, { min: 30 }) * 1000,
        ffmpegTimeoutMs: parseNumber(env.FFMPEG_TIMEOUT_SECONDS, 180, { min: 10 }) * 1000,
        replyToMessage: parseFlag(env.REPLY_TO_MESSAGE, true),
        notifyErrors: parseFlag(env.NOTIFY_ERRORS, true),

        sessionDir: path.resolve(cwd, env.SESSION_DIR || 'whatsapp_session'),
        sessionLock: parseFlag(env.SESSION_LOCK, true),
        healthFile: env.HEALTH_FILE ? path.resolve(cwd, env.HEALTH_FILE) : null,
        pairingNumber: (env.PAIRING_NUMBER || '').replace(/\D/g, ''),

        saveOutputs: parseFlag(env.SAVE_OUTPUTS, false),
        outputsDir: path.resolve(cwd, env.OUTPUTS_DIR || 'outputs'),
        keepOutputs: parseNumber(env.KEEP_OUTPUTS, 15, { min: 1 }),

        logFile: env.LOG_FILE ? path.resolve(cwd, env.LOG_FILE) : (debug ? path.resolve(cwd, 'debug.log') : null),
        debug,
        verifyUpload: parseFlag(env.VERIFY_UPLOAD, debug)
    });
}

module.exports = { MAX_STICKER_BYTES, loadEnvFile, loadConfig, parseNumber, parseFlag };
