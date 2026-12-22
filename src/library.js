'use strict';

/**
 * Pack library: zips kept in a folder on the bot's computer and sent on request.
 *
 * Drop `cats.zip` into the packs folder, open any chat on WhatsApp and write
 * `!a cats`. The bot sends the pack to that chat. Because the chat is the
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

/**
 * Library command: `!a <pack name>` as plain text sends that pack to the chat,
 * `!a list` lists the packs.
 *
 * @param {{ connection: any, config: ReturnType<typeof import('./config').loadConfig> }} context
 * @param {any} message Incoming `WAMessage`.
 * @param {{ query: string }} request Text written after the command.
 */
async function handleLibraryCommand({ connection, config, signal }, message, request) {
    const chat = message.key.remoteJid;
    const packs = listPacks(config.packsDir);
    const names = packs.map((pack) => pack.name).join(', ');

    if (!request.query || LIST_WORDS.includes(normalize(request.query))) {
        await sendText(connection, chat, packs.length
            ? `Packs: ${names}.\nSend ${config.command} <name> to get one.`
            : 'There are no packs yet. Put zips of videos in the packs folder of the bot.');
        return;
    }

    const pack = findPack(config.packsDir, request.query);
    if (!pack) {
        throw new UserError(packs.length
            ? `I have no pack called "${cleanPackName(request.query, '?')}". Available: ${names}.`
            : 'There are no packs yet. Put zips of videos in the packs folder of the bot.');
    }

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

module.exports = { listPacks, findPack, handleLibraryCommand };
