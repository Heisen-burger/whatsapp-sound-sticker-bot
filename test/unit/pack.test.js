'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zipSync } = require('fflate');
const { sendStickerPack, packNameOf, cleanPackName, handleOutboxJob } = require('../../src/pack');
const { UserError } = require('../../src/errors');

const config = { saveOutputs: false, outputsDir: '', keepOutputs: 5, packSendDelayMs: 0, maxPackStickers: 30, maxZipUncompressedBytes: 10_000_000, debug: false };

test.beforeEach(() => test.mock.method(console, 'log', () => {}));
test.afterEach(() => test.mock.restoreAll());

test('cleanPackName strips control characters, collapses spaces and caps the length', () => {
    assert.equal(cleanPackName('  My\n\tpack  ', 'x'), 'My pack');
    assert.equal(cleanPackName('', 'fallback'), 'fallback');
    assert.equal(cleanPackName('a'.repeat(200), 'x').length, 60);
});

test('packNameOf prefers the caption text after the command, then the file name', () => {
    assert.equal(packNameOf({ caption: '!a Funny cats', fileName: 'cats.zip' }), 'Funny cats');
    assert.equal(packNameOf({ caption: '!a', fileName: 'cats.zip' }), 'cats');
    assert.equal(packNameOf({ caption: '!a' }), 'Sticker pack');
});

/** Records what a pack sends; `failOn` names the items whose conversion fails. */
function harness({ failOn = {} } = {}) {
    const texts = [];
    const stickers = [];
    return {
        texts, stickers,
        steps: {
            makeSticker: async (cfg, { video }) => {
                const name = fs.existsSync(video) ? fs.readFileSync(video, 'utf8') : path.basename(video);
                if (failOn[name]) throw failOn[name];
                return { finalDuration: 2 };
            },
            sendSticker: async (connection, chat) => { stickers.push(chat); },
            sendMessage: async (connection, chat, text) => { texts.push(text); }
        }
    };
}

test('sendStickerPack sends every sticker, in order, with an intro and a summary', async () => {
    const h = harness();
    const items = [{ name: 'a.mp4', data: Buffer.from('a') }, { name: 'b.mp4', data: Buffer.from('b') }];
    const result = await sendStickerPack({ connection: {}, config }, 'chat@s.whatsapp.net', items, { name: 'Cats', notes: ['1 file was ignored.'] }, h.steps);
    assert.deepEqual(result, { total: 2, sent: 2, failed: [] });
    assert.equal(h.stickers.length, 2);
    assert.match(h.texts[0], /Sticker pack "Cats": making 2 stickers/);
    assert.match(h.texts[1], /2 of 2 stickers sent\.\n1 file was ignored\./);
});

test('one failing video is skipped and named, the others still arrive', async () => {
    const h = harness({ failOn: { b: new UserError('That video has no audio, so it cannot become a sticker with sound.') } });
    const items = ['a', 'b', 'c'].map((n) => ({ name: `${n}.mp4`, data: Buffer.from(n) }));
    const result = await sendStickerPack({ connection: {}, config }, 'chat', items, { name: 'P' }, h.steps);
    assert.equal(result.sent, 2);
    assert.deepEqual(result.failed, [{ name: 'b.mp4', reason: 'That video has no audio, so it cannot become a sticker with sound.' }]);
    assert.match(h.texts.at(-1), /2 of 3 stickers sent\.\nSkipped b\.mp4: That video has no audio/);
});

test('an unexpected conversion error gives a generic reason, never internal details', async () => {
    const h = harness({ failOn: { a: new Error('ffmpeg exploded at /secret/path') } });
    const result = await sendStickerPack({ connection: {}, config }, 'chat', [{ name: 'a.mp4', data: Buffer.from('a') }], { name: 'P' }, h.steps);
    assert.equal(result.failed[0].reason, 'it could not be converted');
    assert.ok(!h.texts.join('\n').includes('/secret/path'));
});

test('handleOutboxJob rejects an invalid number and a number that is not on WhatsApp', async () => {
    const connection = { waitForOpen: async () => ({ onWhatsApp: async () => [{ exists: false }] }) };
    await assert.rejects(handleOutboxJob({ connection, config }, { dir: '.', to: '12345', files: [] }), /not a valid number/);
    await assert.rejects(handleOutboxJob({ connection, config }, { dir: '.', to: '393331234567', files: [] }), /not on WhatsApp/);
});

test('handleOutboxJob without any video fails instead of sending an empty pack', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-job-'));
    try {
        fs.writeFileSync(path.join(dir, '001-notes.txt'), 'x');
        fs.writeFileSync(path.join(dir, '002-empty.zip'), Buffer.from(zipSync({ 'readme.txt': new Uint8Array(3).fill(1) })));
        const connection = { waitForOpen: async () => ({ onWhatsApp: async () => [{ exists: true, jid: '393331234567@s.whatsapp.net' }] }) };
        await assert.rejects(handleOutboxJob({ connection, config },
            { dir, to: '393331234567', files: ['001-notes.txt', '002-empty.zip'] }), /no video to send/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
