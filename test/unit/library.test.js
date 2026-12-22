'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zipSync } = require('fflate');
const { listPacks, findPack, handleLibraryCommand } = require('../../src/library');
const { parseCommand } = require('../../src/bot');

let dir;
test.beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'packs-test-'));
    for (const name of ['Funny Cats.zip', 'dogs.zip', 'dog-days.zip', '.hidden.zip', 'notes.txt']) fs.writeFileSync(path.join(dir, name), 'x');
    fs.mkdirSync(path.join(dir, 'folder.zip'));
    test.mock.method(console, 'log', () => {});
});
test.afterEach(() => {
    test.mock.restoreAll();
    fs.rmSync(dir, { recursive: true, force: true });
});

test('listPacks lists only visible zip files, sorted', () => {
    assert.deepEqual(listPacks(dir).map((p) => p.name), ['dog-days', 'dogs', 'Funny Cats']);
    assert.deepEqual(listPacks(path.join(dir, 'missing')), []);
});

test('findPack matches case-insensitively, with or without .zip, and by a unique prefix', () => {
    assert.equal(findPack(dir, 'funny cats').name, 'Funny Cats');
    assert.equal(findPack(dir, 'DOGS.ZIP').name, 'dogs');
    assert.equal(findPack(dir, 'fun').name, 'Funny Cats');
    assert.equal(findPack(dir, 'dog'), null, 'two packs start with "dog"');
    assert.equal(findPack(dir, ''), null);
});

test('findPack cannot be pointed outside the folder', () => {
    for (const query of ['../packs-test-x/dogs', '/etc/passwd', '..\\dogs', 'dogs/../dogs']) assert.equal(findPack(dir, query), null, query);
});

const chatMessage = { key: { remoteJid: 'chat@s.whatsapp.net' } };

test('a list request and an unknown name both answer with the available packs', async () => {
    const texts = [];
    const sentConnection = {
        waitForOpen: async () => ({ sendMessage: async (chat, { text }) => { texts.push(text); return { key: { id: '1' } }; } }),
        rememberSent: () => {}
    };
    const config = { packsDir: dir, command: '!a', maxZipBytes: 1e6, maxPackStickers: 30, maxZipUncompressedBytes: 1e7 };
    await handleLibraryCommand({ connection: sentConnection, config }, chatMessage, { query: 'lista' });
    assert.match(texts[0], /Packs: dog-days, dogs, Funny Cats\./);
    await assert.rejects(handleLibraryCommand({ connection: sentConnection, config }, chatMessage, { query: 'nope' }),
        /no pack called "nope"\. Available: dog-days, dogs, Funny Cats/);
});

test('a pack without videos is refused', async () => {
    fs.writeFileSync(path.join(dir, 'empty.zip'), zipSync({ 'a.txt': new Uint8Array(3).fill(1) }));
    const config = { packsDir: dir, command: '!a', maxZipBytes: 1e6, maxPackStickers: 30, maxZipUncompressedBytes: 1e7 };
    await assert.rejects(handleLibraryCommand({ connection: {}, config }, chatMessage, { query: 'empty' }), /has no videos/);
});

const textMessage = (text, fromMe) => ({ key: { id: 'T1', remoteJid: 'c@s.whatsapp.net', fromMe }, message: { conversation: text } });

test('parseCommand accepts "!a <name>" typed by the account owner, and by others only with PACKS_ANYONE', () => {
    const config = { command: '!a', testCommand: '!t', debug: false, packsAnyone: false };
    assert.deepEqual(parseCommand(textMessage('!A Funny  cats', true), config), { kind: 'library', query: 'Funny cats' });
    assert.deepEqual(parseCommand(textMessage('!a', true), config), { kind: 'library', query: '' });
    assert.equal(parseCommand(textMessage('!a cats', false), config), null);
    assert.equal(parseCommand(textMessage('!a cats', false), { ...config, packsAnyone: true }).kind, 'library');
    assert.equal(parseCommand(textMessage('hello !a', true), config), null);
    const extended = { key: { id: 'T2', fromMe: true }, message: { extendedTextMessage: { text: '!a dogs' } } };
    assert.equal(parseCommand(extended, config).query, 'dogs');
});
