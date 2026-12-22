'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { log, dump, setLogFile } = require('../../src/logger');

let dir;
test.beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-test-'));
    test.mock.method(console, 'log', () => {});
});
test.afterEach(() => {
    setLogFile(null);
    test.mock.restoreAll();
    fs.rmSync(dir, { recursive: true, force: true });
});

test('log and dump append to the file, login codes do not', () => {
    const file = path.join(dir, 'sub', 'bot.log');
    setLogFile(file);
    log('IN', 'a command arrived');
    dump('[RAW-IN] raw fields\n#1 text(3) = "abc"');
    log('LOGIN', 'Pairing code: ABCD1234');
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /bot started/);
    assert.match(text, /\[IN\] a command arrived/);
    assert.match(text, /\[RAW-IN\] raw fields\n#1 text\(3\)/);
    assert.ok(!text.includes('ABCD1234'), 'the pairing code stays out of the file');
});

test('a log above the size limit is kept as .old and a new file starts', () => {
    const file = path.join(dir, 'bot.log');
    fs.writeFileSync(file, Buffer.alloc(5 * 1024 * 1024 + 1, 97));
    setLogFile(file);
    assert.ok(fs.existsSync(`${file}.old`));
    assert.ok(fs.statSync(file).size < 200);
});

test('without a log file nothing is written', () => {
    setLogFile(null);
    log('IN', 'x');
    assert.deepEqual(fs.readdirSync(dir), []);
});
