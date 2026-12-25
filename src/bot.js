'use strict';

/**
 * Message routing and job execution.
 *
 * Every command that reaches the bot ends in exactly one visible outcome:
 *
 * - processed: the sticker is sent;
 * - failed: the reason is logged and a short explanation is sent to the chat;
 * - skipped: the command was older than `MAX_MESSAGE_AGE_SECONDS` (for example it
 *   was sent during a long connection outage); this is logged and the chat is
 *   asked to send it again.
 *
 * Commands sent while the bot was not running at all are not processed when it
 * starts: the bot listens to what arrives from that moment on. WhatsApp delivers
 * those queued messages with the upsert type `append` on the first connection;
 * they are logged and dropped (`CATCH_UP_ON_START=1` processes them instead).
 * Commands queued during a reconnection while the bot was running are processed.
 *
 * Nothing is dropped silently, and one broken message or job can never stop
 * the bot from handling the next ones.
 */

const { log, formatKb } = require('./logger');
const { describeError, withTimeout, StepTimeoutError } = require('./retry');
const { createQueue } = require('./queue');
const { UserError, userMessageFor } = require('./errors');
const { handleStickerCommand, handleTestCommand } = require('./handlers');
const { handlePackCommand, handleOutboxJob } = require('./pack');
const { handleLibraryCommand, listPacks, parsePackNumbers } = require('./library');
const { createOutbox } = require('./outbox');
const { isZipDocument } = require('./zip');
const { analyzeIncomingSticker } = require('./whatsapp/inspect');
const { createConnection } = require('./whatsapp/connection');
const { sendText } = require('./whatsapp/send');

/** How many processed message ids are remembered to ignore duplicates. */
const SEEN_IDS_LIMIT = 1000;

/** Messages that wrap the real content and are unwrapped to find the video. */
const CONTENT_WRAPPERS = Object.freeze(['ephemeralMessage', 'documentWithCaptionMessage', 'associatedChildMessage']);
const MAX_WRAPPER_DEPTH = 5;

/** `ContextInfo.PairedMediaType` and `MessageAssociation.AssociationType` values of a video sent in HD. */
const SD_VIDEO_PARENT = 1;
const HD_VIDEO_CHILD = 2;
const HD_VIDEO_DUAL_UPLOAD = 5;
/** How long the standard copy of an HD video waits for the HD one. */
const HD_WAIT_MS = 15_000;

/**
 * Returns the video payload of a message. WhatsApp wraps the real content in
 * other messages in common situations: chats with disappearing messages
 * (`ephemeralMessage`), albums (`associatedChildMessage`) and videos sent as
 * documents (`documentWithCaptionMessage`); those are unwrapped here.
 *
 * @param {any} content `message.message`
 */
function videoOf(content) {
    let current = content;
    for (let depth = 0; current && depth <= MAX_WRAPPER_DEPTH; depth++) {
        if (current.videoMessage) return current.videoMessage;
        const wrapper = CONTENT_WRAPPERS.map((key) => current[key]).find(Boolean);
        current = wrapper && wrapper.message;
    }
    return null;
}

/**
 * A video sent in HD arrives twice: first a standard copy, then the HD one as
 * its child. Tells which of the two a message is. Pure function.
 *
 * @param {any} content `message.message`
 * @returns {{ role: 'parent' } | { role: 'child', parentId: string | null } | null}
 */
function hdCopyOf(content) {
    const pairing = videoOf(content)?.contextInfo?.pairedMediaType;
    let association = content?.messageContextInfo?.messageAssociation;
    let current = content;
    let isChild = false;
    for (let depth = 0; current && depth <= MAX_WRAPPER_DEPTH; depth++) {
        association = association || current.messageContextInfo?.messageAssociation;
        isChild = isChild || Boolean(current.associatedChildMessage);
        const wrapper = CONTENT_WRAPPERS.map((key) => current[key]).find(Boolean);
        current = wrapper && wrapper.message;
    }
    // Album videos are children too, so the wrapper alone says nothing.
    if (isChild && (pairing === HD_VIDEO_CHILD || association?.associationType === HD_VIDEO_DUAL_UPLOAD)) {
        return { role: 'child', parentId: association?.parentMessageKey?.id || null };
    }
    return pairing === SD_VIDEO_PARENT ? { role: 'parent' } : null;
}

/**
 * Returns the document payload of a message, unwrapping the same containers as
 * {@link videoOf} (a document sent with a caption arrives as `documentWithCaptionMessage`).
 *
 * @param {any} content `message.message`
 */
function documentOf(content) {
    let current = content;
    for (let depth = 0; current && depth <= MAX_WRAPPER_DEPTH; depth++) {
        if (current.documentMessage) return current.documentMessage;
        const wrapper = CONTENT_WRAPPERS.map((key) => current[key]).find(Boolean);
        current = wrapper && wrapper.message;
    }
    return null;
}

/**
 * Returns the plain text of a message (typed text, or a text with a link preview).
 *
 * @param {any} content `message.message`
 * @returns {string}
 */
function textOf(content) {
    let current = content;
    for (let depth = 0; current && depth <= MAX_WRAPPER_DEPTH; depth++) {
        const text = current.conversation || (current.extendedTextMessage && current.extendedTextMessage.text);
        if (text) return text;
        const wrapper = CONTENT_WRAPPERS.map((key) => current[key]).find(Boolean);
        current = wrapper && wrapper.message;
    }
    return '';
}

/**
 * Decides whether a message is a bot command: a video whose caption starts with
 * the command word (`!a`, `!A`, `!a whatever`), or a zip document with such a caption
 * (a sticker pack), or a plain text `!a <pack name>` that asks for a pack kept in the packs folder.
 * Library requests are accepted from anyone who writes to the bot, or only from the account that runs it
 * (messages typed on its own phone) when `PACKS_ANYONE=0`. Pure function.
 *
 * @param {any} message Incoming `WAMessage`.
 * @param {{ command: string, testCommand: string, debug: boolean }} config
 * @returns {{ kind: 'sticker' | 'test', video: any } | { kind: 'pack', document: any } | { kind: 'library', query: string } | null}
 */
function parseCommand(message, config) {
    if (!message || !message.message) return null;
    const video = videoOf(message.message);
    const firstWord = video?.caption?.trim().split(/\s+/)[0].toLowerCase();
    if (video && firstWord) {
        if (firstWord === config.command) return { kind: 'sticker', video };
        if (config.debug && firstWord === config.testCommand) return { kind: 'test', video };
        return null;
    }
    const document = video ? null : documentOf(message.message);
    const documentWord = document?.caption?.trim().split(/\s+/)[0].toLowerCase();
    if (document && documentWord === config.command && isZipDocument(document)) return { kind: 'pack', document };
    if (video || document) return null;

    const [word, ...rest] = textOf(message.message).trim().split(/\s+/);
    const allowed = message.key?.fromMe || config.packsAnyone;
    if (word && word.toLowerCase() === config.command && allowed) return { kind: 'library', query: rest.join(' ') };
    if (word && word.toLowerCase() === config.listCommand && allowed) return { kind: 'library', query: 'list' };
    return null;
}

/**
 * Seconds since the message was sent, or `null` when it carries no usable
 * timestamp. Accepts numbers and protobuf `Long` values.
 *
 * @param {any} message
 * @param {number} [nowMs]
 * @returns {number | null}
 */
function messageAgeSeconds(message, nowMs = Date.now()) {
    const raw = message && message.messageTimestamp;
    const seconds = raw && typeof raw === 'object' && typeof raw.toNumber === 'function' ? raw.toNumber() : Number(raw);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return nowMs / 1000 - seconds;
}

/**
 * Whether a caption looks like a mistyped command (`! a`, `¡a`, `!A.`, `hola !a`),
 * so it is worth logging why the video was ignored. Pure function.
 *
 * @param {string | null | undefined} caption
 * @param {string} command
 * @returns {boolean}
 */
function looksLikeCommandAttempt(caption, command) {
    if (!caption) return false;
    const compact = caption.toLowerCase().replace(/¡/g, '!').replace(/\s+/g, '');
    return compact.includes(command);
}

/**
 * @typedef {{ kind: string, video?: any, document?: any, query?: string }} Command
 * @typedef {{ action: 'ignore' }
 *   | { action: 'before-start', command: Command }
 *   | { action: 'skip', command: Command, ageSeconds: number }
 *   | { action: 'process', command: Command }} Classification
 */

/**
 * Classifies an incoming message. Pure function.
 *
 * Messages without a usable timestamp, or dated in the future because of clock
 * differences, are processed: answering late is better than staying silent.
 *
 * @param {any} message
 * @param {{ command: string, testCommand: string, debug: boolean, maxMessageAgeSeconds: number, catchUpOnStart?: boolean }} config
 * @param {object} [delivery]
 * @param {string} [delivery.upsertType] `notify` for live messages, `append` for queued ones.
 * @param {boolean} [delivery.firstSession] Whether it arrived on the first connection after start-up.
 * @param {number} [delivery.nowMs]
 * @returns {Classification}
 */
function classifyMessage(message, config, { upsertType = 'notify', firstSession = false, nowMs = Date.now() } = {}) {
    const command = parseCommand(message, config);
    if (!command) return { action: 'ignore' };
    if (upsertType === 'append' && firstSession && !config.catchUpOnStart) return { action: 'before-start', command };
    const ageSeconds = messageAgeSeconds(message, nowMs);
    if (ageSeconds !== null && ageSeconds > config.maxMessageAgeSeconds) return { action: 'skip', command, ageSeconds };
    return { action: 'process', command };
}

/**
 * Remembers ids in insertion order, forgetting the oldest beyond `limit`.
 *
 * @param {number} limit
 */
function createSeenSet(limit) {
    const ids = new Set();
    return {
        /** @returns {boolean} `true` the first time an id is seen. */
        add(id) {
            if (ids.has(id)) return false;
            ids.add(id);
            if (ids.size > limit) ids.delete(ids.values().next().value);
            return true;
        }
    };
}

/** @param {number} seconds */
const formatAge = (seconds) => (seconds >= 120 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds)}s`);

/**
 * Sends `text` to the chat of `message`; failures are logged, never thrown.
 *
 * @param {(connection: any, chat: string, text: string, quoted?: any) => Promise<any>} reply
 */
async function tellChat(reply, connection, message, text) {
    try {
        await reply(connection, message.key.remoteJid, text, message);
    } catch (error) {
        log('ERR', `could not send a message to ${message.key.remoteJid}: ${describeError(error)}`);
    }
}

/** How long a timed-out pack gets to stop after the video it is working on. */
const CANCEL_GRACE_MS = 30_000;

/**
 * Runs `task` with a time limit. On timeout the task gets an abort signal and a short grace period to
 * stop, so a pack does not keep sending stickers (and a finished outbox job does not delete its files
 * under a running one) after the caller has already reported the failure.
 *
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} task
 * @param {number} timeoutMs
 * @param {string} label
 * @param {number} [graceMs] Wait this long for the task to stop after a timeout; `0` to not wait.
 * @returns {Promise<T>}
 */
async function runWithDeadline(task, timeoutMs, label, graceMs = 0) {
    const controller = new AbortController();
    const running = Promise.resolve().then(() => task(controller.signal));
    try {
        return await withTimeout(running, timeoutMs, label);
    } catch (error) {
        if (error instanceof StepTimeoutError) {
            controller.abort();
            if (graceMs > 0) {
                let timer;
                await Promise.race([running.catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, graceMs); })]);
                clearTimeout(timer);
            }
        }
        throw error;
    }
}

/**
 * Time limit of a command. A request for several packs gets one pack limit for each, plus the pauses.
 *
 * @param {Command} command
 * @param {ReturnType<typeof import('./config').loadConfig>} config
 */
function deadlineFor(command, config) {
    if (command.kind === 'pack') return config.packJobTimeoutMs;
    if (command.kind !== 'library') return config.jobTimeoutMs;
    const packs = Math.min((parsePackNumbers(command.query) || [1]).length || 1, config.maxPacksPerRequest || 1);
    return packs * config.packJobTimeoutMs + (packs - 1) * (config.packGapMs || 0);
}

/**
 * Runs one command handler with a time limit and turns any failure into a log
 * line and, when allowed, a reply. Never throws.
 *
 * @param {object} context
 * @param {any} context.connection
 * @param {ReturnType<typeof import('./config').loadConfig>} context.config
 * @param {(connection: any, chat: string, text: string, quoted?: any) => Promise<any>} [context.reply]
 * @param {(context: any, message: any, media: any) => Promise<void>} handler
 * @param {any} message
 * @param {Command} command
 * @returns {Promise<'done' | 'rejected' | 'failed'>}
 */
async function runJob({ connection, config, reply = sendText }, handler, message, command) {
    const id = message.key.id;
    try {
        const isPack = command.kind === 'pack' || command.kind === 'library';
        await runWithDeadline((signal) => handler({ connection, config, signal }, message, command.video || command.document || command),
            deadlineFor(command, config), `${command.kind} job ${id}`, isPack ? CANCEL_GRACE_MS : 0);
        return 'done';
    } catch (error) {
        if (error instanceof UserError) {
            log('OUT', `rejected ${id}: ${error.message}`);
            await tellChat(reply, connection, message, error.message);
            return 'rejected';
        }
        log('ERR', `failed processing ${id} at step "${error && error.step ? error.step : '?'}": ${describeError(error)}` +
            `${error && error.stack ? `\n${error.stack}` : ''}`);
        if (config.notifyErrors) await tellChat(reply, connection, message, userMessageFor(error));
        return 'failed';
    }
}

/**
 * Wires the connection, the queue and the handlers together.
 *
 * @param {ReturnType<typeof import('./config').loadConfig>} config
 * @param {object} [dependencies] Injectable for tests.
 * @param {typeof createConnection} [dependencies.connectionFactory]
 * @param {{ sticker: Function, test: Function, pack?: Function, library?: Function, outbox?: Function }} [dependencies.handlers]
 * @param {typeof sendText} [dependencies.reply]
 * @param {number} [dependencies.hdWaitMs]
 */
function createBot(config, {
    connectionFactory = createConnection,
    handlers = { sticker: handleStickerCommand, test: handleTestCommand, pack: handlePackCommand, library: handleLibraryCommand, outbox: handleOutboxJob },
    reply = sendText,
    hdWaitMs = HD_WAIT_MS
} = {}) {
    const queue = createQueue(config.maxParallelJobs, {
        onQueued: (pending) => log('QUEUE', `waiting (${pending} pending)`)
    });
    const seen = createSeenSet(SEEN_IDS_LIMIT);
    /** @type {Promise<string>[]} */
    const jobs = [];
    /** Standard copies waiting for their HD one, by message id. */
    const held = new Map();

    /**
     * Logs live videos whose caption looks like a mistyped command, so the
     * mistake is visible instead of looking like a deaf bot. With `DEBUG=1`
     * every ignored video is logged.
     *
     * @param {any} message
     * @param {{ upsertType: string, firstSession: boolean }} delivery
     */
    function logIgnoredVideo(message, delivery) {
        const video = videoOf(message.message);
        if (!video || delivery.upsertType === 'append') return;
        if (!config.debug && !looksLikeCommandAttempt(video.caption, config.command)) return;
        log('IN', `video ignored: its caption is not ${config.command} | chat=${message.key.remoteJid}`);
    }

    /**
     * Logs a `!a <name>` text that was ignored because it did not come from the account running the bot,
     * so a pack request that does nothing is explained in the log.
     *
     * @param {any} message
     */
    function logIgnoredText(message) {
        if (message.key.fromMe || config.packsAnyone) return;
        const [word] = textOf(message.message).trim().split(/\s+/);
        if (!word || word.toLowerCase() !== config.command) return;
        log('SKIP', `${config.command} text ignored | chat=${message.key.remoteJid} | from=${message.key.participant || message.key.remoteJid} | ` +
            'pack requests are accepted only from the account running the bot (PACKS_ANYONE=1 allows everyone)');
    }

    /**
     * Handles one incoming message. Errors stay inside this message.
     *
     * @param {any} message
     * @param {any} sock Socket that delivered it (used by debug tooling only).
     * @param {{ upsertType: string, firstSession: boolean }} delivery
     */
    function handleMessage(message, sock, delivery) {
        if (!message || !message.message || !message.key) return;

        if (config.debug) {
            log('DEBUG', `incoming message | ${Object.keys(message.message).join(', ')} | chat=${message.key.remoteJid} | fromMe=${Boolean(message.key.fromMe)}`);
        }

        const sticker = message.message.stickerMessage;
        if (config.debug && sticker && sticker.fileSha256 && sock) {
            analyzeIncomingSticker(sock, message, sticker)
                .catch((error) => log('ERR', `analysing incoming sticker: ${describeError(error)}`));
        }

        const result = classifyMessage(message, config, delivery);
        if (result.action === 'ignore') {
            logIgnoredVideo(message, delivery);
            logIgnoredText(message);
            return;
        }
        if (!seen.add(message.key.id)) return;

        const hd = hdCopyOf(message.message);
        const sentBy = `${message.key.remoteJid}|${message.key.participant || ''}|${Boolean(message.key.fromMe)}`;
        if (hd?.role === 'child') {
            const parentId = hd.parentId || [...held].find(([, entry]) => entry.sentBy === sentBy)?.[0];
            const waiting = held.get(parentId);
            if (waiting) {
                clearTimeout(waiting.timer);
                held.delete(parentId);
                log('IN', `HD copy of ${parentId} received; using it`);
                waiting.resolve(route(message, result));
                return;
            }
            // Marking the parent as seen drops it if it arrives after its HD copy.
            if (parentId && !seen.add(parentId)) {
                log('SKIP', `HD copy ${message.key.id} ignored: its standard copy ${parentId} was already handled`);
                return;
            }
        }
        if (hd?.role === 'parent' && result.action === 'process') {
            jobs.push(new Promise((resolve) => {
                const timer = setTimeout(() => {
                    held.delete(message.key.id);
                    log('IN', `no HD copy of ${message.key.id} arrived; using the standard one`);
                    resolve(route(message, result));
                }, hdWaitMs);
                held.set(message.key.id, { sentBy, timer, resolve });
            }));
            return;
        }
        route(message, result);
    }

    /**
     * Logs or queues a command that has passed the duplicate checks.
     *
     * @param {any} message
     * @param {Exclude<Classification, { action: 'ignore' }>} result
     * @returns {Promise<string> | undefined} The job or reply started, if any.
     */
    function route(message, result) {
        if (result.action === 'before-start') {
            log('SKIP', `${result.command.kind} command ${message.key.id} was sent before the bot started; ignored`);
            return;
        }

        const sender = message.key.fromMe ? 'me' : (message.key.participant || message.key.remoteJid);
        if (result.action === 'skip') {
            log('SKIP', `${result.command.kind} command ${message.key.id} from ${sender} ignored: sent ` +
                `${formatAge(result.ageSeconds)} ago (limit ${formatAge(config.maxMessageAgeSeconds)})`);
            if (config.notifyErrors) {
                jobs.push(tellChat(reply, connection, message,
                    'I was offline when you sent this video. Please send it again.').then(() => 'skipped'));
                return jobs[jobs.length - 1];
            }
            return;
        }

        const { command } = result;
        const { video, document } = command;
        log('IN', `${command.kind} command | chat=${message.key.remoteJid} | from=${sender} | ` + (command.kind === 'library'
            ? `pack="${command.query || '(list)'}"`
            : document
            ? `zip=${document.fileName || '?'} ${formatKb(Number(document.fileLength || 0))}`
            : `video=${video.seconds ?? '?'}s ${formatKb(Number(video.fileLength || 0))} ${video.width ?? '?'}x${video.height ?? '?'}`));

        const handler = { test: handlers.test, pack: handlers.pack, library: handlers.library }[command.kind] || handlers.sticker;
        const job = queue.run(() => runJob({ connection, config, reply }, handler, message, command));
        jobs.push(job);
        if (jobs.length > 100) jobs.splice(0, jobs.length - 100);
        return job;
    }

    /**
     * Runs a job queued from the PC (`send` command) in the same queue as chat commands.
     * Never rejects: a failure becomes the job's result.
     *
     * @param {{ id: string, dir: string, to: string, name: string | null, files: string[] }} job
     * @returns {Promise<{ status: string, [key: string]: any }>}
     */
    function runOutboxJob(job) {
        const run = queue.run(async () => {
            try {
                const result = await runWithDeadline((signal) => handlers.outbox({ connection, config, signal }, job),
                    config.packJobTimeoutMs, `outbox job ${job.id}`, CANCEL_GRACE_MS);
                return { status: result.failed.length ? 'partial' : 'done', ...result };
            } catch (error) {
                if (error instanceof UserError) {
                    log('OUT', `rejected outbox job ${job.id}: ${error.message}`);
                    return { status: 'failed', error: error.message };
                }
                log('ERR', `outbox job ${job.id} failed: ${describeError(error)}${error && error.stack ? `\n${error.stack}` : ''}`);
                return { status: 'failed', error: userMessageFor(error) };
            }
        });
        jobs.push(run.then(() => 'outbox'));
        if (jobs.length > 100) jobs.splice(0, jobs.length - 100);
        return run;
    }

    const connection = connectionFactory({
        config,
        onMessages: ({ messages, type }, sock, meta = {}) => {
            const delivery = { upsertType: type || 'notify', firstSession: Boolean(meta.firstSession) };
            for (const message of messages || []) {
                try {
                    handleMessage(message, sock, delivery);
                } catch (error) {
                    log('ERR', `could not handle message ${message?.key?.id ?? '?'}: ${describeError(error)}`);
                }
            }
        }
    });

    return {
        connection,
        queue,
        runOutboxJob,
        start: () => connection.start(),
        stop: () => connection.stop(),
        /** Waits for every job started so far (used by tests and shutdown). */
        settle: () => Promise.all(jobs)
    };
}

/**
 * Connects to WhatsApp and starts handling messages.
 *
 * @param {ReturnType<typeof import('./config').loadConfig>} config
 */
async function startBot(config) {
    const bot = createBot(config);
    if (config.logFile) log('CONFIG', `the log is also written to ${config.logFile}`);
    log('CONFIG', `command ${config.command} | max ${config.maxSeconds}s | max frames ${config.maxFrames} | ` +
        `audio ${config.audioKbps} kbps | lead ${config.audioLeadMs}ms | ${config.catchUpOnStart ? 'catches up on start' : 'new commands only on start'} | ` +
        `missed during reconnections up to ${formatAge(config.maxMessageAgeSeconds)} | ` +
        `packs folder ${config.packsDir} (${listPacks(config.packsDir).length} zip) | job limit ${config.jobTimeoutMs / 1000}s | save files ${config.saveOutputs ? `yes (${config.outputsDir})` : 'no'} | ` +
        `debug ${config.debug ? 'yes' : 'no'}`);
    if (config.debug) log('CONFIG', `debug: ${config.testCommand} sends audio test variants; incoming sound stickers are analysed.`);
    await bot.start();
    if (config.outbox) {
        const outbox = createOutbox({
            dir: config.outboxDir,
            pollMs: config.outboxPollMs,
            onJob: bot.runOutboxJob,
            canTake: () => bot.connection.isOpen && bot.queue.active + bot.queue.pending < config.maxParallelJobs
        });
        outbox.start();
        const stop = bot.stop;
        bot.stop = () => { outbox.stop(); stop(); };
    }
    return bot;
}

module.exports = {
    startBot, createBot, runJob, classifyMessage, looksLikeCommandAttempt, messageAgeSeconds, parseCommand, createSeenSet, hdCopyOf, videoOf, documentOf, textOf, runWithDeadline
};
