'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createConversionCache, cacheFor } = require('../../src/conversion-cache');
const { sendStickerPack } = require('../../src/pack');

let dir;
let work;
test.beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-test-'));
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-work-'));
    test.mock.method(console, 'log', () => {});
});
test.afterEach(() => {
    test.mock.restoreAll();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
});

const settings = { maxSeconds: 25 };
const make = (options = {}) => createConversionCache({ dir: path.join(dir, 'c'), maxBytes: 1e6, settings, ...options });
const files = () => ({ webp: path.join(work, 'a.webp'), ogg: path.join(work, 'a.ogg') });

test('the key follows the video bytes and the settings, not the file name', async () => {
    const cache = make();
    const a = path.join(work, 'a.mp4');
    const b = path.join(work, 'b.mp4');
    fs.writeFileSync(a, 'same bytes');
    fs.writeFileSync(b, 'same bytes');
    assert.equal(await cache.keyFor({ file: a }), await cache.keyFor({ file: b }));
    assert.equal(await cache.keyFor({ file: a }), await cache.keyFor({ data: Buffer.from('same bytes') }));
    assert.notEqual(await cache.keyFor({ data: Buffer.from('other') }), await cache.keyFor({ data: Buffer.from('same bytes') }));
    const slower = make({ settings: { maxSeconds: 10 } });
    assert.notEqual(await slower.keyFor({ data: Buffer.from('x') }), await cache.keyFor({ data: Buffer.from('x') }));
});

test('a stored conversion is restored with its duration, and a miss returns null', async () => {
    const cache = make();
    const key = await cache.keyFor({ data: Buffer.from('video') });
    assert.equal(cache.restore(key, files()), null);

    const source = files();
    fs.writeFileSync(source.webp, 'WEBP');
    fs.writeFileSync(source.ogg, 'OGG');
    cache.store(key, { ...source, finalDuration: 3.2 });
    fs.rmSync(source.webp);
    fs.rmSync(source.ogg);

    assert.deepEqual(cache.restore(key, source), { finalDuration: 3.2 });
    assert.equal(fs.readFileSync(source.webp, 'utf8'), 'WEBP');
    assert.equal(fs.readFileSync(source.ogg, 'utf8'), 'OGG');
});

test('an incomplete entry counts as a miss', async () => {
    const cache = make();
    const key = await cache.keyFor({ data: Buffer.from('video') });
    const source = files();
    fs.writeFileSync(source.webp, 'W');
    fs.writeFileSync(source.ogg, 'O');
    cache.store(key, { ...source, finalDuration: 1 });
    fs.rmSync(path.join(dir, 'c', `${key}.ogg`));
    assert.equal(cache.restore(key, files()), null);
});

test('the tray images are cached under the key of the first video', async () => {
    const cache = make();
    const key = await cache.keyFor({ data: Buffer.from('video') });
    assert.equal(cache.restoreTray(key), null);
    cache.storeTray(key, { trayPng: Buffer.from('png'), thumbnailJpg: Buffer.from('jpg') });
    const tray = cache.restoreTray(key);
    assert.equal(tray.trayPng.toString(), 'png');
    assert.equal(tray.thumbnailJpg.toString(), 'jpg');
});

test('the cache is trimmed to its size, oldest files first', async () => {
    const cache = make({ maxBytes: 250 });
    const source = files();
    for (const [index, name] of ['one', 'two', 'three'].entries()) {
        fs.writeFileSync(source.webp, 'w'.repeat(60));
        fs.writeFileSync(source.ogg, 'o'.repeat(60));
        const key = await cache.keyFor({ data: Buffer.from(name) });
        cache.store(key, { ...source, finalDuration: 1 });
        const old = new Date(Date.now() - (3 - index) * 10_000);
        for (const file of fs.readdirSync(path.join(dir, 'c'))) fs.utimesSync(path.join(dir, 'c', file), old, old);
    }
    const left = fs.readdirSync(path.join(dir, 'c')).reduce((sum, file) => sum + fs.statSync(path.join(dir, 'c', file)).size, 0);
    assert.ok(left <= 250, `kept ${left} bytes`);
});

test('cacheFor returns null when the cache is switched off', () => {
    assert.equal(cacheFor({ cache: false }), null);
    assert.ok(cacheFor({ cache: true, cacheDir: dir, cacheMaxBytes: 1e6, maxSeconds: 1, maxFrames: 1, maxStickerBytes: 1, audioKbps: 1, audioLeadMs: 1 }));
});

test('a pack converts each video once and reuses it the second time', async () => {
    let conversions = 0;
    let trays = 0;
    const steps = {
        makeSticker: async (config, { webp, ogg }) => { conversions++; fs.writeFileSync(webp, 'W'); fs.writeFileSync(ogg, 'O'); return { finalDuration: 2 }; },
        sendSticker: async () => {},
        sendMessage: async () => {},
        makeTray: async () => { trays++; return { trayPng: Buffer.from('p'), thumbnailJpg: Buffer.from('j') }; },
        sendPack: async (c, chat, pack) => ({ stickers: pack.stickers.length, zipBytes: 1 })
    };
    const config = { saveOutputs: false, outputsDir: '', keepOutputs: 5, packSendDelayMs: 0, packFormat: 'both' };
    const cache = make();
    const items = () => ['a', 'b'].map((n) => ({ name: `${n}.mp4`, data: Buffer.from(n) }));

    await sendStickerPack({ connection: {}, config }, 'chat', items(), { name: 'P', cache }, steps);
    assert.equal(conversions, 2);
    assert.equal(trays, 1);

    const result = await sendStickerPack({ connection: {}, config }, 'chat', items(), { name: 'P', cache }, steps);
    assert.equal(conversions, 2, 'no video was converted again');
    assert.equal(trays, 1, 'the icon came from the cache too');
    assert.equal(result.sent, 2);
});
