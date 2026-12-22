'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { zipSync } = require('fflate');
const { extractVideos, isZipDocument, isVideoName } = require('../../src/zip');
const { UserError } = require('../../src/errors');

const bytes = (n) => new Uint8Array(n).fill(7);
const limits = { maxEntries: 30, maxUncompressedBytes: 10_000_000 };

test('isZipDocument accepts zip mimetypes and .zip names, rejects other documents', () => {
    assert.equal(isZipDocument({ mimetype: 'application/zip', fileName: 'x' }), true);
    assert.equal(isZipDocument({ mimetype: 'application/x-zip-compressed' }), true);
    assert.equal(isZipDocument({ mimetype: 'application/octet-stream', fileName: 'Clips.ZIP' }), true);
    assert.equal(isZipDocument({ mimetype: 'application/pdf', fileName: 'a.pdf' }), false);
    assert.equal(isZipDocument(null), false);
});

test('extractVideos keeps videos in natural name order and counts the rest as ignored', () => {
    const zip = zipSync({
        '10.mp4': bytes(5), '2.mp4': bytes(5), 'notes.txt': bytes(5), 'sub/B.MOV': bytes(5),
        '__MACOSX/2.mp4': bytes(5), 'sub/.hidden.mp4': bytes(5), 'empty.mp4': new Uint8Array(0)
    });
    const { videos, ignored, truncated } = extractVideos(zip, limits);
    assert.deepEqual(videos.map((v) => v.name), ['2.mp4', '10.mp4', 'B.MOV']);
    assert.equal(ignored, 4);
    assert.equal(truncated, 0);
});

test('extractVideos never returns a path, even for hostile entry names', () => {
    const zip = zipSync({ '../../etc/evil.mp4': bytes(5), 'C:\\windows\\x.mp4': bytes(5) });
    const { videos } = extractVideos(zip, limits);
    for (const video of videos) assert.ok(!/[\\/]/.test(video.name), video.name);
    assert.equal(videos.length, 2);
});

test('extractVideos stops at maxEntries and reports the rest', () => {
    const zip = zipSync({ 'a.mp4': bytes(5), 'b.mp4': bytes(5), 'c.mp4': bytes(5) });
    const { videos, truncated } = extractVideos(zip, { ...limits, maxEntries: 2 });
    assert.equal(videos.length, 2);
    assert.equal(truncated, 1);
});

test('extractVideos rejects an archive that inflates past the limit before inflating it', () => {
    const zip = zipSync({ 'big.mp4': new Uint8Array(2_000_000) }, { level: 9 });
    assert.ok(zip.length < 10_000, 'the test archive must be tiny when compressed');
    assert.throws(() => extractVideos(zip, { maxEntries: 5, maxUncompressedBytes: 1_000_000 }),
        (error) => error instanceof UserError && /too big/.test(error.message));
});

test('extractVideos turns a damaged zip into a UserError', () => {
    assert.throws(() => extractVideos(Buffer.from('this is not a zip'), limits), UserError);
});

test('isVideoName is case-insensitive', () => {
    assert.equal(isVideoName('a.MP4'), true);
    assert.equal(isVideoName('a.gif'), false);
});

test('extractVideos counts stored entries by their real size, even when the header claims 1 byte', () => {
    const big = new Uint8Array(3_000_000).fill(7);
    const zip = Buffer.from(zipSync({ 'a.mp4': [big, { level: 0 }] }));
    const centralDirectory = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const entryCount = 30;
    const eocd = zip.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const entry = zip.subarray(centralDirectory, eocd);
    // the central directory is repeated, each copy pointing at the same 3 MB of data
    const copies = Array.from({ length: entryCount }, (_, i) => {
        const copy = Buffer.from(entry);
        copy.writeUInt32LE(1, 24); // lie about the uncompressed size
        copy.write(String.fromCharCode(97 + (i % 26)), 46, 'latin1');
        return copy;
    });
    const tail = Buffer.from(zip.subarray(eocd));
    tail.writeUInt16LE(entryCount, 8);
    tail.writeUInt16LE(entryCount, 10);
    tail.writeUInt32LE(Buffer.concat(copies).length, 12);
    const hostile = Buffer.concat([zip.subarray(0, centralDirectory), ...copies, tail]);
    assert.throws(() => extractVideos(hostile, { maxEntries: 30, maxUncompressedBytes: 10_000_000 }), UserError);
});
