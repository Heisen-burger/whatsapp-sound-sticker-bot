'use strict';

/**
 * Pack library: zips kept in a folder on the bot's computer and sent on request.
 *
 * Drop `cats.zip` into the packs folder, open any chat on WhatsApp and write
 * `!a cats`, or `!list-packs` and then `!a 1,3` with the numbers of the list.
 * The bot sends the packs to that chat, one after the other. Because the chat is the
 * recipient, sending a pack to someone needs no phone number.
 *
 * The name written in the chat is only compared with the names of the files
 * found in the folder; it is never joined to a path, so it cannot point
 * anywhere else.
 */

const fs = require('node:fs');
const path = require('node:path');
const { log } = require('./logger');
const { UserError } = require('./errors');
const { extractVideos, isZipName } = require('./zip');
const { sendStickerPack, cleanPackName } = require('./pack');
const { sendText } = require('./whatsapp/send');
const { cacheFor } = require('./conversion-cache');

/** Words that ask for the list of packs instead of a pack. */
const LIST_WORDS = Object.freeze(['list', 'lista']);

/** @param {string} text */
const normalize = (text) => text.toLowerCase().replace(/\.zip$/, '').replace(/\s+/g, ' ').trim();

/**
 * Packs available in `dir`, sorted by name. A missing folder means no packs.
 *
 * @param {string} dir
 * @returns {Array<{ name: string, key: string, file: string }>}
 */
function listPacks(dir) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return [];
    }
    return entries
        .filter((entry) => entry.isFile() && isZipName(entry.name) && !entry.name.startsWith('.'))
        .map((entry) => {
            const name = path.basename(entry.name, path.extname(entry.name));
            return { name, key: normalize(name), file: path.join(dir, entry.name) };
        })
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

/**
 * Finds the pack a person asked for: an exact name (any case, `.zip` optional),
 * otherwise a name that starts with the request when only one does.
 *
 * @param {string} dir
 * @param {string} query
 * @returns {{ name: string, file: string } | null}
 */
function findPack(dir, query) {
    const wanted = normalize(query);
    if (!wanted) return null;
    const packs = listPacks(dir);
    const exact = packs.find((pack) => pack.key === wanted);
    if (exact) return exact;
    const prefixed = packs.filter((pack) => pack.key.startsWith(wanted));
    return prefixed.length === 1 ? prefixed[0] : null;
}

/** Chats that are receiving packs: one request per chat at a time. */
const busyChats = new Set();

/**
 * Pack numbers of a request such as `1,3 5-7`, in the order written, without repeats.
 *
 * @param {string} query
 * @returns {number[] | null} `null` when the text is not a list of numbers.
 */
function parsePackNumbers(query) {
    const text = String(query || '').trim();
    if (!/^\d{1,3}(\s*-\s*\d{1,3})?(\s*[,;\s]\s*\d{1,3}(\s*-\s*\d{1,3})?)*[,;]?$/.test(text)) return null;
    const numbers = [];
    for (const [, from, to] of text.matchAll(/(\d+)(?:\s*-\s*(\d+))?/g)) {
        const first = Number(from);
        const last = to ? Number(to) : first;
        for (let n = first; n <= Math.min(last, first + 100); n++) if (!numbers.includes(n)) numbers.push(n);
    }
    return numbers;
}

/** Numbered list of the packs, one per line. */
const numbered = (packs) => packs.map((pack, index) => `${index + 1}. ${pack.name}`).join('\n');

/** @param {number} ms @param {AbortSignal} [signal] */
const pause = (ms, signal) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

/**
 * Library command: `!a <pack name>` as plain text sends that pack to the chat,
 * `!a 1,3` sends the packs with those numbers, `!list-packs` (or `!a list`) lists them.
 *
 * @param {{ connection: any, config: ReturnType<typeof import('./config').loadConfig> }} context
 * @param {any} message Incoming `WAMessage`.
 * @param {{ query: string }} request Text written after the command.
 */
async function handleLibraryCommand({ connection, config, signal }, message, request) {
    const chat = message.key.remoteJid;
    const packs = listPacks(config.packsDir);
    const none = 'There are no packs yet. Put zips of videos in the packs folder of the bot.';

    if (!request.query || LIST_WORDS.includes(normalize(request.query))) {
        await sendText(connection, chat, packs.length
            ? `Packs:\n${numbered(packs)}\n\nSend ${config.command} 1,2 (or a range such as 1-3) or ${config.command} <name>.`
            : none);
        return;
    }
    if (!packs.length) throw new UserError(none);

    // A file name wins over a number, so a pack called "2024" stays reachable.
    const numbers = packs.some((pack) => pack.key === normalize(request.query)) ? null : parsePackNumbers(request.query);
    let wanted;
    if (numbers) {
        const unknown = numbers.filter((n) => n < 1 || n > packs.length);
        if (unknown.length || !numbers.length) {
            throw new UserError(`There is no pack number ${unknown.join(', ') || request.query}. Packs:\n${numbered(packs)}`);
        }
        if (numbers.length > config.maxPacksPerRequest) {
            throw new UserError(`Ask for at most ${config.maxPacksPerRequest} packs at a time.`);
        }
        wanted = numbers.map((n) => packs[n - 1]);
    } else {
        const pack = findPack(config.packsDir, request.query);
        if (!pack) throw new UserError(`I have no pack called "${cleanPackName(request.query, '?')}". Packs:\n${numbered(packs)}`);
        wanted = [pack];
    }

    if (busyChats.has(chat)) throw new UserError('I am still sending packs to this chat. Ask again when they are done.');
    busyChats.add(chat);
    try {
        for (const [index, pack] of wanted.entries()) {
            if (signal && signal.aborted) return;
            // Space the packs out: a burst of stickers gets numbers blocked.
            if (index > 0) await pause(config.packGapMs, signal);
            if (signal && signal.aborted) return;
            try {
                await sendLibraryPack({ connection, config, signal }, chat, pack);
            } catch (error) {
                if (wanted.length === 1 || !(error instanceof UserError)) throw error;
                await sendText(connection, chat, error.message);
            }
        }
    } finally {
        busyChats.delete(chat);
    }
}

/**
 * Sends one pack of the folder to `chat`.
 *
 * @param {{ connection: any, config: ReturnType<typeof import('./config').loadConfig>, signal?: AbortSignal }} context
 * @param {string} chat
 * @param {{ name: string, file: string }} pack
 */
async function sendLibraryPack({ connection, config, signal }, chat, pack) {
    if (fs.statSync(pack.file).size > config.maxZipBytes) {
        throw new UserError(`The pack "${pack.name}" is too big (limit ${Math.round(config.maxZipBytes / 1048576)} MB).`);
    }
    const extracted = extractVideos(fs.readFileSync(pack.file), {
        maxEntries: config.maxPackStickers, maxUncompressedBytes: config.maxZipUncompressedBytes
    });
    if (extracted.videos.length === 0) throw new UserError(`The pack "${pack.name}" has no videos.`);

    log('PACK', `library "${pack.name}": ${extracted.videos.length} video(s) | chat=${chat}`);
    const notes = [];
    if (extracted.truncated) notes.push(`A pack holds at most ${config.maxPackStickers} videos; ${extracted.truncated} more were left out.`);
    await sendStickerPack({ connection, config, signal }, chat, extracted.videos.map((video) => ({ name: video.name, data: video.data })),
        { name: cleanPackName(pack.name, 'Sticker pack'), notes, cache: cacheFor(config) });
}

module.exports = { listPacks, findPack, parsePackNumbers, handleLibraryCommand };
