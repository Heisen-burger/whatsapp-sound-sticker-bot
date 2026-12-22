'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { submitJob, readResult, createOutbox } = require('../../src/outbox');
const { waitUntil } = require('../helpers/fake-baileys');

let dir;
let source;
test.beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-test-'));
    source = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-src-'));
    test.mock.method(console, 'log', () => {});
});
test.afterEach(() => {
    test.mock.restoreAll();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(source, { recursive: true, force: true });
});

const makeFile = (name) => {
    const file = path.join(source, name);
    fs.writeFileSync(file, 'data');
    return file;
};

test('submitJob publishes a complete job folder and leaves no temporary folder', () => {
    const id = submitJob(dir, { to: '393331234567', name: 'Pack', files: [makeFile('a.mp4'), makeFile('b.zip')] });
    assert.deepEqual(fs.readdirSync(dir), [id]);
    const spec = JSON.parse(fs.readFileSync(path.join(dir, id, 'job.json'), 'utf8'));
    assert.deepEqual(spec.files, ['001-a.mp4', '002-b.zip']);
    assert.equal(spec.to, '393331234567');
    assert.ok(fs.existsSync(path.join(dir, id, '001-a.mp4')));
});

test('the outbox runs a queued job once, writes its result and deletes the files', async () => {
    const seen = [];
    const outbox = createOutbox({
        dir, pollMs: 20,
        onJob: async (job) => { seen.push({ ...job, existed: fs.existsSync(path.join(job.dir, job.files[0])) }); return { status: 'done', sent: 1, total: 1, failed: [] }; }
    });
    outbox.start();
    const id = submitJob(dir, { to: '393331234567', files: [makeFile('a.mp4')] });
    await waitUntil(() => readResult(dir, id) !== null);
    outbox.stop();

    assert.equal(seen.length, 1);
    assert.equal(seen[0].existed, true);
    assert.equal(readResult(dir, id).status, 'done');
    assert.deepEqual(fs.readdirSync(dir).filter((name) => !name.startsWith('.')), []);
    assert.ok(!fs.existsSync(path.join(dir, `.run-${id}`)));
});

test('a handler that throws becomes a failed result and does not stop the outbox', async () => {
    let calls = 0;
    const outbox = createOutbox({ dir, pollMs: 20, onJob: async () => { if (++calls === 1) throw new Error('boom'); return { status: 'done' }; } });
    outbox.start();
    const first = submitJob(dir, { to: '393331234567', files: [makeFile('a.mp4')] });
    await waitUntil(() => readResult(dir, first) !== null);
    const second = submitJob(dir, { to: '393331234567', files: [makeFile('b.mp4')] });
    await waitUntil(() => readResult(dir, second) !== null);
    outbox.stop();

    assert.equal(readResult(dir, first).status, 'failed');
    assert.equal(readResult(dir, first).error, 'boom');
    assert.equal(readResult(dir, second).status, 'done');
});

test('a malformed job is reported as failed', async () => {
    const outbox = createOutbox({ dir, pollMs: 20, onJob: async () => ({ status: 'done' }) });
    outbox.start();
    fs.mkdirSync(path.join(dir, '0000000000001-bad'));
    fs.writeFileSync(path.join(dir, '0000000000001-bad', 'job.json'), '{"to": 5}');
    await waitUntil(() => readResult(dir, '0000000000001-bad') !== null);
    outbox.stop();
    assert.equal(readResult(dir, '0000000000001-bad').status, 'failed');
});

test('start discards jobs that were running when the previous process died', () => {
    fs.mkdirSync(path.join(dir, '.run-123-abc'));
    fs.writeFileSync(path.join(dir, '.run-123-abc', 'job.json'), '{}');
    const outbox = createOutbox({ dir, pollMs: 1000, onJob: async () => { throw new Error('must not run'); } });
    outbox.start();
    outbox.stop();
    assert.equal(readResult(dir, '123-abc').status, 'failed');
    assert.ok(!fs.existsSync(path.join(dir, '.run-123-abc')));
});

test('a folder still being copied (no job.json yet) is left alone', async () => {
    let calls = 0;
    const outbox = createOutbox({ dir, pollMs: 20, onJob: async () => { calls++; return { status: 'done' }; } });
    outbox.start();
    fs.mkdirSync(path.join(dir, '999-half'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    outbox.stop();
    assert.equal(calls, 0);
});

test('canTake keeps jobs in their folders until the bot can start them', async () => {
    let allowed = false;
    const seen = [];
    const outbox = createOutbox({ dir, pollMs: 20, canTake: () => allowed, onJob: async (job) => { seen.push(job.id); return { status: 'done' }; } });
    outbox.start();
    const id = submitJob(dir, { to: '393331234567', files: [makeFile('a.mp4')] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(seen, []);
    assert.ok(fs.existsSync(path.join(dir, id, 'job.json')), 'still waiting, not claimed');
    allowed = true;
    await waitUntil(() => readResult(dir, id) !== null);
    outbox.stop();
    assert.deepEqual(seen, [id]);
});
