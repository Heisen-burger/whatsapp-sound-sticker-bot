'use strict';

/**
 * Regression tests for silent failures: every command must end with a sticker,
 * a reply explaining the problem, or a logged skip; a broken or hung job must
 * not block the following ones.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    parseCommand, classifyMessage, looksLikeCommandAttempt, messageAgeSeconds, createSeenSet, runJob, createBot
} = require('../../src/bot');
const { clipDuration } = require('../../src/handlers');
const { UserError } = require('../../src/errors');
const { waitUntil, sleep } = require('../helpers/fake-baileys');

const baseConfig = {
    command: '!a', testCommand: '!t', debug: false, maxMessageAgeSeconds: 600,
    maxParallelJobs: 2, jobTimeoutMs: 1000, notifyErrors: true
};
const nowSeconds = () => Math.floor(Date.now() / 1000);
let nextId = 0;
const videoMessage = ({ caption = '!a', ageSeconds = 1, id = `ID${++nextId}` } = {}) => ({
    key: { id, remoteJid: 'chat@s.whatsapp.net', fromMe: false },
    messageTimestamp: nowSeconds() - ageSeconds,
    message: { videoMessage: { caption, seconds: 5 } }
});

let logs;
test.beforeEach(() => {
    logs = [];
    test.mock.method(console, 'log', (line) => logs.push(String(line)));
});
test.afterEach(() => test.mock.restoreAll());

/** Builds a bot over a fake connection and records replies and handler calls. */
function makeBot({ config = {}, sticker, pack, outbox, hdWaitMs = 20 } = {}) {
    let onMessages;
    const replies = [];
    const handled = [];
    const connection = { start: async () => {}, stop: () => {} };
    const bot = createBot({ ...baseConfig, ...config }, {
        connectionFactory: (options) => { onMessages = options.onMessages; return connection; },
        handlers: {
            sticker: sticker || (async (context, message) => { handled.push(message.key.id); }),
            test: async () => {},
            pack: pack || (async (context, message, document) => { handled.push(`pack:${document.fileName}`); }),
            outbox: outbox || (async () => ({ total: 1, sent: 1, failed: [] }))
        },
        reply: async (conn, chat, text) => { replies.push(text); },
        hdWaitMs
    });
    const deliver = (...messages) => onMessages({ messages, type: 'notify' }, {}, { firstSession: true });
    /** Delivers messages the way WhatsApp hands over queued ones. */
    const deliverQueued = (firstSession, ...messages) => onMessages({ messages, type: 'append' }, {}, { firstSession });
    return { bot, deliver, deliverQueued, replies, handled };
}

test('parseCommand recognises the sticker command case-insensitively', () => {
    const command = parseCommand(videoMessage({ caption: '  !A ' }), baseConfig);
    assert.equal(command.kind, 'sticker');
    assert.equal(command.video.seconds, 5);
});

test('parseCommand accepts videos sent as documents with a caption', () => {
    const message = { message: { documentWithCaptionMessage: { message: { videoMessage: { caption: '!a' } } } } };
    assert.equal(parseCommand(message, baseConfig).kind, 'sticker');
});

test('parseCommand finds videos wrapped by disappearing messages, albums and documents', () => {
    const video = { caption: '!a', seconds: 3 };
    const wrapped = {
        ephemeral: { ephemeralMessage: { message: { videoMessage: video } } },
        album: { associatedChildMessage: { message: { videoMessage: video } } },
        ephemeralDocument: { ephemeralMessage: { message: { documentWithCaptionMessage: { message: { videoMessage: video } } } } }
    };
    for (const [name, content] of Object.entries(wrapped)) {
        const command = parseCommand({ key: { id: name }, message: content }, baseConfig);
        assert.equal(command && command.kind, 'sticker', name);
        assert.equal(command.video.seconds, 3, name);
    }
});

test('parseCommand does not unwrap view-once videos', () => {
    const video = { caption: '!a', seconds: 3 };
    for (const key of ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']) {
        assert.equal(parseCommand({ key: { id: key }, message: { [key]: { message: { videoMessage: video } } } }, baseConfig), null, key);
    }
});

test('parseCommand accepts text after the command word but not other words', () => {
    assert.equal(parseCommand(videoMessage({ caption: '!a hola bot' }), baseConfig).kind, 'sticker');
    assert.equal(parseCommand(videoMessage({ caption: '!a\nline two' }), baseConfig).kind, 'sticker');
    assert.equal(parseCommand(videoMessage({ caption: '!ab' }), baseConfig), null);
    assert.equal(parseCommand(videoMessage({ caption: 'hola !a' }), baseConfig), null);
});

test('looksLikeCommandAttempt spots mistyped commands only', () => {
    for (const caption of ['! a', '¡a', '!A.', 'hola !a', ' !a?']) assert.equal(looksLikeCommandAttempt(caption, '!a'), true, caption);
    for (const caption of ['look at this', '', null, 'a!', 'jaja']) assert.equal(looksLikeCommandAttempt(caption, '!a'), false, String(caption));
});

test('a mistyped command is logged; ordinary videos from other people are not', async () => {
    const { bot, deliver, handled } = makeBot();
    deliver(videoMessage({ caption: '! a' }));
    deliver(videoMessage({ caption: 'look at this' }));
    deliver(videoMessage({ caption: '' }));
    await bot.settle();
    assert.deepEqual(handled, []);
    assert.equal(logs.filter((line) => /video ignored: its caption is not !a/.test(line)).length, 1);
});

test('with DEBUG every ignored video is logged', async () => {
    const { bot, deliver } = makeBot({ config: { debug: true } });
    deliver(videoMessage({ caption: 'look at this' }));
    await bot.settle();
    assert.equal(logs.filter((line) => /video ignored/.test(line)).length, 1);
});

test('commands sent before the bot started are not processed nor answered', async () => {
    const { bot, deliverQueued, handled, replies } = makeBot();
    deliverQueued(true, videoMessage({ id: 'BEFORE', ageSeconds: 60 }));
    await bot.settle();
    assert.deepEqual(handled, []);
    assert.deepEqual(replies, [], 'no messages are sent to chats about things from before start-up');
    assert.ok(logs.some((line) => /BEFORE was sent before the bot started/.test(line)));
});

test('videos queued before start-up do not flood the log', async () => {
    const { bot, deliverQueued } = makeBot();
    deliverQueued(true, videoMessage({ caption: '! a' }), videoMessage({ caption: 'old video' }));
    await bot.settle();
    assert.equal(logs.filter((line) => /video ignored/.test(line)).length, 0);
});

test('commands missed during a reconnection while running are processed', async () => {
    const { bot, deliverQueued, handled } = makeBot();
    deliverQueued(false, videoMessage({ id: 'DURING_OUTAGE', ageSeconds: 90 }));
    await bot.settle();
    assert.deepEqual(handled, ['DURING_OUTAGE']);
});

test('CATCH_UP_ON_START=1 processes commands sent before start-up', async () => {
    const { bot, deliverQueued, handled } = makeBot({ config: { catchUpOnStart: true } });
    deliverQueued(true, videoMessage({ id: 'CATCH_UP', ageSeconds: 60 }));
    await bot.settle();
    assert.deepEqual(handled, ['CATCH_UP']);
});

test('classifyMessage separates live, pre-start and reconnection deliveries', () => {
    const message = videoMessage({ ageSeconds: 30 });
    assert.equal(classifyMessage(message, baseConfig, { upsertType: 'notify', firstSession: true }).action, 'process');
    assert.equal(classifyMessage(message, baseConfig, { upsertType: 'append', firstSession: true }).action, 'before-start');
    assert.equal(classifyMessage(message, baseConfig, { upsertType: 'append', firstSession: false }).action, 'process');
});

test('a command in a chat with disappearing messages is processed', async () => {
    const { bot, deliver, handled } = makeBot();
    const message = {
        key: { id: 'EPH1', remoteJid: 'chat@s.whatsapp.net', fromMe: false },
        messageTimestamp: nowSeconds(),
        message: { ephemeralMessage: { message: { videoMessage: { caption: '!a', seconds: 4 } } } }
    };
    deliver(message);
    await bot.settle();
    assert.deepEqual(handled, ['EPH1']);
});

test('parseCommand ignores other messages', () => {
    assert.equal(parseCommand(videoMessage({ caption: 'hello' }), baseConfig), null);
    assert.equal(parseCommand({ message: { videoMessage: {} } }, baseConfig), null);
    assert.equal(parseCommand({ message: { conversation: '!a' } }, baseConfig), null);
    assert.equal(parseCommand({ message: null }, baseConfig), null);
});

test('the test command only works in debug mode', () => {
    assert.equal(parseCommand(videoMessage({ caption: '!t' }), baseConfig), null);
    assert.equal(parseCommand(videoMessage({ caption: '!t' }), { ...baseConfig, debug: true }).kind, 'test');
});

test('messageAgeSeconds handles numbers, Long values and missing timestamps', () => {
    const now = 1_000_000_000;
    assert.equal(messageAgeSeconds({ messageTimestamp: now / 1000 - 30 }, now), 30);
    assert.equal(messageAgeSeconds({ messageTimestamp: { toNumber: () => now / 1000 - 45 } }, now), 45);
    assert.equal(messageAgeSeconds({}, now), null);
    assert.equal(messageAgeSeconds({ messageTimestamp: 'garbage' }, now), null);
});

test('commands delivered after a short outage are still processed', () => {
    const fiveMinutesLate = videoMessage({ ageSeconds: 300 });
    assert.equal(classifyMessage(fiveMinutesLate, baseConfig).action, 'process');
});

test('very old commands are skipped, not silently dropped', () => {
    const result = classifyMessage(videoMessage({ ageSeconds: 3600 }), baseConfig);
    assert.equal(result.action, 'skip');
    assert.ok(result.ageSeconds >= 3600);
});

test('clock differences and missing timestamps never hide a command', () => {
    assert.equal(classifyMessage(videoMessage({ ageSeconds: -600 }), baseConfig).action, 'process', 'timestamp in the future');
    const noTimestamp = { ...videoMessage(), messageTimestamp: undefined };
    assert.equal(classifyMessage(noTimestamp, baseConfig).action, 'process');
    assert.equal(classifyMessage(videoMessage({ caption: 'hi' }), baseConfig).action, 'ignore');
});

test('createSeenSet detects duplicates and forgets the oldest ids', () => {
    const seen = createSeenSet(2);
    assert.equal(seen.add('a'), true);
    assert.equal(seen.add('a'), false);
    seen.add('b');
    seen.add('c');
    assert.equal(seen.add('a'), true, '"a" was evicted and counts as new again');
});

test('clipDuration uses the real length capped at the maximum', () => {
    assert.equal(clipDuration(8.4, 9, 25), 8.4);
    assert.equal(clipDuration(120, 120, 25), 25);
    assert.equal(clipDuration(null, 7, 25), 7);
    assert.equal(clipDuration(null, undefined, 25), 25);
});

test('runJob reports success', async () => {
    const replies = [];
    const result = await runJob({ connection: {}, config: baseConfig, reply: async (c, chat, text) => replies.push(text) },
        async () => {}, videoMessage(), { kind: 'sticker', video: {} });
    assert.equal(result, 'done');
    assert.deepEqual(replies, []);
});

test('runJob logs a failure and tells the chat', async () => {
    const replies = [];
    const result = await runJob({ connection: {}, config: baseConfig, reply: async (c, chat, text) => replies.push(text) },
        async () => { throw Object.assign(new Error('ffmpeg exploded'), { step: 'convert (ffmpeg)' }); },
        videoMessage(), { kind: 'sticker', video: {} });
    assert.equal(result, 'failed');
    assert.equal(replies.length, 1);
    assert.match(replies[0], /could not make that sticker/);
    assert.ok(logs.some((line) => /convert \(ffmpeg\).*ffmpeg exploded/.test(line)), 'the real cause is in the log');
});

test('runJob always explains request problems, even with NOTIFY_ERRORS=0', async () => {
    const replies = [];
    const result = await runJob(
        { connection: {}, config: { ...baseConfig, notifyErrors: false }, reply: async (c, chat, text) => replies.push(text) },
        async () => { throw new UserError('That video has no audio.'); }, videoMessage(), { kind: 'sticker', video: {} });
    assert.equal(result, 'rejected');
    assert.deepEqual(replies, ['That video has no audio.']);
});

test('runJob stops waiting for a hung job and reports it', async () => {
    const replies = [];
    const startedAt = Date.now();
    const result = await runJob(
        { connection: {}, config: { ...baseConfig, jobTimeoutMs: 30 }, reply: async (c, chat, text) => replies.push(text) },
        () => new Promise(() => {}), videoMessage(), { kind: 'sticker', video: {} });
    assert.equal(result, 'failed');
    assert.ok(Date.now() - startedAt < 500);
    assert.match(replies[0], /took too long/);
});

test('runJob never throws, even if the error reply cannot be sent', async () => {
    const result = await runJob(
        { connection: {}, config: baseConfig, reply: async () => { throw new Error('Connection Closed'); } },
        async () => { throw new Error('boom'); }, videoMessage(), { kind: 'sticker', video: {} });
    assert.equal(result, 'failed');
    assert.ok(logs.some((line) => /could not send a message/.test(line)));
});

test('a command is processed once even if WhatsApp delivers it twice', async () => {
    const { bot, deliver, handled } = makeBot();
    const message = videoMessage();
    deliver(message);
    deliver(message);
    await bot.settle();
    assert.deepEqual(handled, [message.key.id]);
});

test('an old command is logged and the chat is asked to send it again', async () => {
    const { bot, deliver, handled, replies } = makeBot();
    deliver(videoMessage({ ageSeconds: 7200 }));
    await bot.settle();
    assert.deepEqual(handled, []);
    assert.match(replies[0], /offline/);
    assert.ok(logs.some((line) => /\[SKIP\]/.test(line)));
});

test('a failing job does not stop the next commands', async () => {
    let calls = 0;
    const { bot, deliver, replies } = makeBot({
        sticker: async () => { calls++; if (calls === 1) throw new Error('first one breaks'); }
    });
    deliver(videoMessage());
    deliver(videoMessage());
    await bot.settle();
    assert.equal(calls, 2);
    assert.equal(replies.length, 1, 'only the failed one gets an error reply');
});

test('hung jobs free their queue slot so later commands still run', async () => {
    const done = [];
    const { bot, deliver } = makeBot({
        config: { maxParallelJobs: 1, jobTimeoutMs: 30 },
        sticker: async (context, message) => {
            if (message.key.id === 'hang') return new Promise(() => {});
            done.push(message.key.id);
        }
    });
    deliver(videoMessage({ id: 'hang' }), videoMessage({ id: 'after' }));
    await waitUntil(() => done.includes('after'), 1000);
    await bot.settle();
});

test('malformed messages are ignored without breaking the batch', async () => {
    const { bot, deliver, handled } = makeBot();
    const good = videoMessage();
    deliver(null, { message: {} }, { key: { id: 'x' }, message: { videoMessage: null } }, good);
    await bot.settle();
    await sleep(5);
    assert.deepEqual(handled, [good.key.id]);
});

const zipMessage = ({ caption = '!a', fileName = 'clips.zip', mimetype = 'application/zip', wrapped = false } = {}) => {
    const document = { caption, fileName, mimetype, fileLength: 1000 };
    return {
        key: { id: `ID${++nextId}`, remoteJid: 'chat@s.whatsapp.net', fromMe: false },
        messageTimestamp: nowSeconds() - 1,
        message: wrapped ? { documentWithCaptionMessage: { message: { documentMessage: document } } } : { documentMessage: document }
    };
};

test('parseCommand turns a zip with the command caption into a pack command', () => {
    for (const wrapped of [false, true]) {
        const command = parseCommand(zipMessage({ caption: '!A My pack', wrapped }), baseConfig);
        assert.equal(command.kind, 'pack');
        assert.equal(command.document.fileName, 'clips.zip');
    }
});

test('parseCommand ignores a zip without the command and documents that are not zips', () => {
    assert.equal(parseCommand(zipMessage({ caption: 'look at this' }), baseConfig), null);
    assert.equal(parseCommand(zipMessage({ caption: '' }), baseConfig), null);
    assert.equal(parseCommand(zipMessage({ fileName: 'a.pdf', mimetype: 'application/pdf' }), baseConfig), null);
});

test('a pack command reaches the pack handler with the document', async () => {
    const { bot, deliver, handled } = makeBot();
    deliver(zipMessage({ fileName: 'cats.zip' }));
    await bot.settle();
    assert.deepEqual(handled, ['pack:cats.zip']);
});

test('a pack job gets the longer pack timeout, a video job keeps the normal one', async () => {
    const slow = async () => { await sleep(150); };
    const { bot, deliver, replies } = makeBot({ config: { jobTimeoutMs: 50, packJobTimeoutMs: 1000 }, sticker: slow, pack: slow });
    deliver(zipMessage());
    deliver(videoMessage());
    await bot.settle();
    assert.equal(replies.length, 1, 'only the video job times out');
});

test('runOutboxJob returns the pack result, and turns failures into a failed result', async () => {
    const ok = makeBot({ outbox: async () => ({ total: 2, sent: 1, failed: [{ name: 'b.mp4', reason: 'x' }] }) });
    assert.equal((await ok.bot.runOutboxJob({ id: '1' })).status, 'partial');

    const rejected = makeBot({ outbox: async () => { throw new UserError('393 is not on WhatsApp.'); } });
    assert.deepEqual(await rejected.bot.runOutboxJob({ id: '2' }), { status: 'failed', error: '393 is not on WhatsApp.' });

    const broken = makeBot({ outbox: async () => { throw new Error('internal detail'); } });
    const result = await broken.bot.runOutboxJob({ id: '3' });
    assert.equal(result.status, 'failed');
    assert.ok(!result.error.includes('internal detail'));
});

test('runWithDeadline aborts the task on timeout and waits for it to stop', async () => {
    const { runWithDeadline } = require('../../src/bot');
    let stoppedAt = null;
    const started = Date.now();
    await assert.rejects(runWithDeadline(async (signal) => {
        while (!signal.aborted) await sleep(10);
        await sleep(40);
        stoppedAt = Date.now();
    }, 60, 'slow job', 2000), /slow job/);
    assert.ok(stoppedAt !== null, 'the task finished before the rejection reached the caller');
    assert.ok(Date.now() - started < 1000);
});

test('runWithDeadline does not wait past the grace period for a task that ignores the signal', async () => {
    const { runWithDeadline } = require('../../src/bot');
    const started = Date.now();
    await assert.rejects(runWithDeadline(() => new Promise(() => {}), 30, 'hung', 100), /hung/);
    assert.ok(Date.now() - started < 1000);
});

test('a pack request from another account is ignored with a log line that says why', async () => {
    const { bot, deliver, handled } = makeBot({ config: { packsAnyone: false } });
    deliver({ key: { id: 'X1', remoteJid: 'chat@s.whatsapp.net', fromMe: false }, messageTimestamp: nowSeconds(), message: { conversation: '!a cats' } });
    await bot.settle();
    assert.deepEqual(handled, []);
    assert.ok(logs.some((line) => line.includes('pack requests are accepted only from the account running the bot')), logs.join('\n'));
});

const hdParent = (id) => {
    const message = videoMessage({ id });
    message.message.videoMessage.contextInfo = { pairedMediaType: 1 };
    return message;
};
const hdChild = (id, parentId) => {
    const message = videoMessage({ id });
    message.message = {
        messageContextInfo: parentId ? { messageAssociation: { associationType: 5, parentMessageKey: { id: parentId } } } : {},
        associatedChildMessage: { message: { videoMessage: { ...message.message.videoMessage, contextInfo: { pairedMediaType: 2 } } } }
    };
    return message;
};

test('a video sent in HD makes one sticker, from the HD copy', async () => {
    for (const parentId of ['SD', null]) {
        const { bot, deliver, handled } = makeBot({ hdWaitMs: 1000 });
        deliver(hdParent('SD'));
        deliver(hdChild('HD', parentId));
        await bot.settle();
        assert.deepEqual(handled, ['HD'], String(parentId));
    }
});

test('the standard copy is used when the HD one never arrives, and a late one is ignored', async () => {
    const { bot, deliver, handled } = makeBot();
    deliver(hdParent('SD'));
    await bot.settle();
    deliver(hdChild('HD', 'SD'));
    await bot.settle();
    assert.deepEqual(handled, ['SD']);
});

test('an HD copy arriving before its standard one makes one sticker', async () => {
    const { bot, deliver, handled } = makeBot();
    deliver(hdChild('HD', 'SD'), hdParent('SD'));
    await bot.settle();
    assert.deepEqual(handled, ['HD']);
});

test('album videos are not mistaken for HD copies', async () => {
    const { bot, deliver, handled } = makeBot();
    const album = (id) => {
        const message = videoMessage({ id });
        message.message = {
            messageContextInfo: { messageAssociation: { associationType: 1, parentMessageKey: { id: 'ALBUM' } } },
            associatedChildMessage: { message: message.message }
        };
        return message;
    };
    deliver(album('A1'), album('A2'));
    await bot.settle();
    assert.deepEqual(handled, ['A1', 'A2']);
});
