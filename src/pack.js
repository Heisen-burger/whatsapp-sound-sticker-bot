'use strict';

/**
 * Sticker packs: many videos become many sound stickers sent to one chat.
 *
 * A pack is an intro message, the sound stickers one after the other and a closing
 * summary. `PACK_FORMAT` can add, or send instead, one native WhatsApp sticker pack
 * (experimental, see `whatsapp/sticker-pack.js`).
 *
 * Two entry points feed the same sender:
 * - {@link handlePackCommand}: a zip received in a chat, answered in that chat;
 * - {@link handleOutboxJob}: videos and zips queued from the PC with the
 *   `send` command, delivered to a phone number.
 *
 * One video that fails never stops the pack. The summary names the ones that did.
 */

const fs = require('node:fs');
const path = require('node:path');
const { log } = require('./logger');
const { describeError } = require('./retry');
const { createWorkDir } = require('./workdir');
const { createQueue } = require('./queue');
const { UserError } = require('./errors');
const { downloadBuffer, makeSoundSticker } = require('./handlers');
const { normalizeNumber } = require('./phone');
const { extractVideos, isVideoName, isZipName } = require('./zip');
const { sendSoundSticker, sendText, CONNECTION_WAIT_MS } = require('./whatsapp/send');
const { sendNativePack, makeTrayImages, maxStickersPerPack } = require('./whatsapp/sticker-pack');
const { cacheFor } = require('./conversion-cache');

const MAX_NAME_LENGTH = 60;

/** Zips are far bigger than single videos: more time per attempt, fewer retries. */
const ZIP_DOWNLOAD_STEP = Object.freeze({ retries: 1, timeoutMs: 300_000 });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A pack name that is safe to print in a chat: no control characters, one line.
 *
 * @param {string | null | undefined} raw
 * @param {string} fallback
 */
function cleanPackName(raw, fallback) {
    const name = String(raw || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH);
    return name || fallback;
}

/**
 * Pack name for a zip received in a chat: the text after the command in the
 * caption, otherwise the zip file name without its extension.
 *
 * @param {{ caption?: string | null, fileName?: string | null }} document
 */
function packNameOf(document) {
    const rest = String(document.caption || '').trim().split(/\s+/).slice(1).join(' ');
    return cleanPackName(rest, cleanPackName(path.basename(document.fileName || '', path.extname(document.fileName || '')), 'Sticker pack'));
}

/**
 * @typedef {object} PackItem
 * @property {string} name Shown in the summary.
 * @property {string} [file] Video on disk (read in place, never modified).
 * @property {Uint8Array} [data] Video bytes (written to the work folder when its turn comes).
 */

/**
 * @typedef {object} PackResult
 * @property {number} total Videos tried.
 * @property {number} sent Stickers delivered.
 * @property {Array<{ name: string, reason: string }>} failed
 */

/**
 * Converts every item and sends the stickers to `chat`, one by one.
 *
 * @param {object} context
 * @param {any} context.connection
 * @param {ReturnType<typeof import('./config').loadConfig>} context.config
 * @param {AbortSignal} [context.signal] Set when the job timed out: the pack stops before the next video.
 * @param {string} chat Destination chat.
 * @param {PackItem[]} items
 * @param {object} options
 * @param {string} options.name Pack name for the intro message.
 * @param {any} [options.quoted] Message the intro replies to.
 * @param {string[]} [options.notes] Extra lines for the closing summary.
 * @param {ReturnType<typeof import('./conversion-cache').createConversionCache> | null} [options.cache]
 *        Reuses videos converted before (only for packs the owner supplies).
 * @param {object} [steps] Replaceable in tests.
 *
 * `config.packFormat` picks what the chat gets: `stickers` (one sound sticker per video, the default),
 * `native` (one WhatsApp sticker pack with the sound of each sticker) or `both` (the sound stickers, then the pack).
 * @returns {Promise<PackResult>}
 */
async function sendStickerPack({ connection, config, signal }, chat, items, { name, quoted, notes = [], cache = null }, steps = {}) {
    const {
        makeSticker = makeSoundSticker, sendSticker = sendSoundSticker, sendMessage = sendText,
        makeTray = makeTrayImages, sendPack = sendNativePack
    } = steps;
    const format = config.packFormat || 'stickers';
    const wantsPack = format !== 'stickers';
    /** @type {Array<{ name: string, webp: Buffer }>} */
    const packStickers = [];
    /** @type {{ trayPng: Buffer, thumbnailJpg: Buffer } | null} */
    let trayImages = null;
    const extraNotes = [];
    const work = createWorkDir(config);
    /** Conversions still running must end before the work folder is deleted. */
    const running = [];
    let stopped = false;
    /** @type {PackResult} */
    const result = { total: items.length, sent: 0, failed: [] };
    try {
        const count = `${items.length} sticker${items.length === 1 ? '' : 's'}`;
        await sendMessage(connection, chat, format === 'native'
            ? `Sticker pack "${name}": making a pack of ${count}.`
            : `Sticker pack "${name}": making ${count}. They arrive one by one${wantsPack ? ', then the pack' : ''}.`, quoted);

        // Videos are converted ahead, `packParallel` at a time; stickers are still sent in order.
        const converters = createQueue(config.packParallel || 1);
        const converted = items.map((item, index) => converters.run(async () => {
            if (stopped || (signal && signal.aborted)) return null;
            const folder = path.join(work.dir, String(index + 1).padStart(3, '0'));
            fs.mkdirSync(folder, { recursive: true });
            const video = item.file || path.join(folder, 'input.mp4');
            const webp = path.join(folder, 'sticker.webp');
            const ogg = path.join(folder, 'audio.ogg');
            const ensureVideo = () => {
                if (!item.file && !fs.existsSync(video)) fs.writeFileSync(video, /** @type {Uint8Array} */ (item.data));
            };
            const job = { folder, video, webp, ogg, ensureVideo, key: null, made: null, error: null };
            try {
                job.key = cache ? await cache.keyFor(item) : null;
                job.made = job.key ? cache.restore(job.key, { webp, ogg }) : null;
                if (job.made) {
                    log('CACHE', `${item.name}: converted before, reused`);
                } else {
                    ensureVideo();
                    job.made = await makeSticker(config, { video, webp, ogg });
                    if (job.key) cache.store(job.key, { webp, ogg, finalDuration: job.made.finalDuration });
                }
            } catch (error) {
                job.error = error;
            }
            return job;
        }));
        running.push(...converted);

        for (const [index, item] of items.entries()) {
            const job = await converted[index];
            if (!job || (signal && signal.aborted)) break;
            const { folder, video, webp, ogg, ensureVideo, key, made } = job;
            try {
                if (job.error) throw job.error;
                if (wantsPack) {
                    packStickers.push({
                        name: item.name, webp: fs.readFileSync(webp), ogg: config.packNativeAudio === false ? undefined : fs.readFileSync(ogg)
                    });
                    if (!trayImages) {
                        // A missing icon must not fail the sticker: the next video gets a try.
                        try {
                            trayImages = key ? cache.restoreTray(key) : null;
                            if (!trayImages) {
                                ensureVideo();
                                trayImages = await makeTray(video, folder);
                                if (key) cache.storeTray(key, trayImages);
                            }
                        } catch (error) {
                            log('ERR', `no pack icon from "${item.name}": ${describeError(error)}`);
                        }
                    }
                }
                if (format !== 'native') {
                    await sendSticker(connection, chat, {
                        webpPath: webp, oggPath: ogg, seconds: Math.max(1, Math.round(made.finalDuration)), debug: config.debug
                    });
                }
                result.sent++;
                log('PACK', `${index + 1}/${items.length} sent | ${item.name} | chat=${chat}`);
            } catch (error) {
                const reason = error instanceof UserError ? error.message : 'it could not be converted';
                result.failed.push({ name: item.name, reason });
                log('ERR', `pack item ${index + 1}/${items.length} "${item.name}" failed: ${describeError(error)}`);
            } finally {
                delete item.data;
                if (!work.persistent) fs.rmSync(folder, { recursive: true, force: true });
            }
            // The pause spaces out messages; a native-only pack sends none while converting.
            if (format !== 'native' && index < items.length - 1 && config.packSendDelayMs > 0) await sleep(config.packSendDelayMs);
        }

        if (signal && signal.aborted) {
            log('PACK', `"${name}" stopped after ${result.sent} of ${result.total} stickers: the job ran out of time`);
            return result;
        }

        if (wantsPack && packStickers.length > 0) {
            const limit = maxStickersPerPack(config.packNativeAudio !== false);
            const left = packStickers.splice(limit);
            if (left.length) {
                extraNotes.push(`A WhatsApp sticker pack holds at most ${limit} stickers; ${left.length} are not in it.`);
                if (format === 'native') {
                    result.sent -= left.length;
                }
            }
            try {
                if (!trayImages) throw new Error('no pack icon could be made');
                const sentPack = await sendPack(connection, chat, {
                    name, publisher: config.packPublisher || 'Sound Sticker Bot', stickers: packStickers, ...trayImages, dir: work.dir, debug: config.debug
                });
                log('PACK', `native pack "${name}" sent | ${sentPack.stickers} sticker(s), ${Math.round(sentPack.zipBytes / 1024)} KB | chat=${chat}`);
            } catch (error) {
                log('ERR', `native pack "${name}" failed: ${describeError(error)}${error && error.stack ? `\n${error.stack}` : ''}`);
                if (format === 'native') {
                    result.failed.push(...packStickers.map((sticker) => ({ name: sticker.name, reason: 'the pack could not be sent' })));
                    result.sent = 0;
                } else {
                    extraNotes.push('The sticker pack itself could not be sent.');
                }
            }
        }

        const lines = [`Pack "${name}": ${result.sent} of ${result.total} stickers sent.`];
        for (const failure of result.failed) lines.push(`Skipped ${failure.name}: ${failure.reason}`);
        lines.push(...extraNotes, ...notes);
        await sendMessage(connection, chat, lines.join('\n'));
        return result;
    } finally {
        stopped = true;
        await Promise.allSettled(running);
        work.cleanup();
    }
}

/**
 * Closing notes about what the zip reader left out.
 *
 * @param {{ ignored: number, truncated: number }} extracted
 * @param {number} maxPackStickers
 */
function notesFor({ ignored, truncated }, maxPackStickers) {
    const notes = [];
    if (truncated) notes.push(`A pack holds at most ${maxPackStickers} videos; ${truncated} more were left out.`);
    if (ignored) notes.push(`${ignored} file${ignored === 1 ? '' : 's'} that ${ignored === 1 ? 'is' : 'are'} not video${ignored === 1 ? '' : 's'} ${ignored === 1 ? 'was' : 'were'} ignored.`);
    return notes;
}

/**
 * Zip command: a zip of videos received in a chat becomes a pack sent to that chat.
 *
 * @param {{ connection: any, config: ReturnType<typeof import('./config').loadConfig> }} context
 * @param {any} message Incoming `WAMessage`.
 * @param {any} document Its `documentMessage` payload.
 */
async function handlePackCommand({ connection, config, signal }, message, document) {
    const chat = message.key.remoteJid;
    const size = Number(document.fileLength || 0);
    if (size > config.maxZipBytes) {
        throw new UserError(`That zip is too big (${Math.round(size / 1048576)} MB, limit ${Math.round(config.maxZipBytes / 1048576)} MB).`);
    }

    // `fileLength` is what the sender's app claims; the bytes received are what counts.
    let buffer = await downloadBuffer(connection, message, ZIP_DOWNLOAD_STEP);
    if (buffer.length > config.maxZipBytes) {
        throw new UserError(`That zip is too big (limit ${Math.round(config.maxZipBytes / 1048576)} MB).`);
    }
    const extracted = extractVideos(buffer, { maxEntries: config.maxPackStickers, maxUncompressedBytes: config.maxZipUncompressedBytes });
    buffer = null;
    if (extracted.videos.length === 0) throw new UserError('I found no videos inside that zip.');

    const name = packNameOf(document);
    log('PACK', `"${name}": ${extracted.videos.length} video(s) | chat=${chat}`);
    await sendStickerPack({ connection, config, signal }, chat, extracted.videos.map((video) => ({ name: video.name, data: video.data })), {
        name,
        quoted: config.replyToMessage ? message : undefined,
        notes: notesFor(extracted, config.maxPackStickers)
    });
}

/**
 * Outbox job: videos and zips prepared on the PC, sent as one pack to a number.
 *
 * @param {{ connection: any, config: ReturnType<typeof import('./config').loadConfig> }} context
 * @param {{ dir: string, to: string, name?: string | null, files: string[] }} job
 * @returns {Promise<PackResult>}
 */
async function handleOutboxJob({ connection, config, signal }, job) {
    const digits = normalizeNumber(job.to);
    if (!digits) throw new UserError(`"${job.to}" is not a valid number. Use the international format, for example 393331234567.`);

    const sock = await connection.waitForOpen(CONNECTION_WAIT_MS);
    const [registered] = (await sock.onWhatsApp(`${digits}@s.whatsapp.net`)) || [];
    if (!registered || !registered.exists) throw new UserError(`${digits} is not on WhatsApp.`);

    /** @type {PackItem[]} */
    const items = [];
    const notes = [];
    const unreadable = [];
    let unzippedBytes = 0;
    for (const name of job.files) {
        const file = path.join(job.dir, path.basename(name));
        if (isVideoName(name)) {
            items.push({ name, file });
        } else if (isZipName(name)) {
            try {
                // One memory budget for the whole job, not one per zip.
                const extracted = extractVideos(fs.readFileSync(file), {
                    maxEntries: Math.max(0, config.maxPackStickers - items.length),
                    maxUncompressedBytes: config.maxZipUncompressedBytes - unzippedBytes
                });
                unzippedBytes += extracted.videos.reduce((sum, video) => sum + video.data.length, 0);
                items.push(...extracted.videos.map((video) => ({ name: `${name}/${video.name}`, data: video.data })));
                notes.push(...notesFor(extracted, config.maxPackStickers));
            } catch (error) {
                unreadable.push({ name, reason: error instanceof UserError ? error.message : 'could not be read' });
            }
        } else {
            unreadable.push({ name, reason: 'is not a video or a zip' });
        }
    }
    if (items.length > config.maxPackStickers) {
        notes.push(`A pack holds at most ${config.maxPackStickers} videos; ${items.length - config.maxPackStickers} more were left out.`);
        items.length = config.maxPackStickers;
    }
    if (items.length === 0) throw new UserError('There is no video to send.');

    const result = await sendStickerPack({ connection, config, signal }, registered.jid || `${digits}@s.whatsapp.net`, items, {
        name: cleanPackName(job.name, 'Sticker pack'),
        cache: cacheFor(config),
        notes: [...notes, ...unreadable.map((item) => `Skipped ${item.name}: ${item.reason}`)]
    });
    result.failed.push(...unreadable);
    result.total += unreadable.length;
    return result;
}

module.exports = { cleanPackName, packNameOf, sendStickerPack, handlePackCommand, handleOutboxJob };
