'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { describeWebp, describeOpus, describePackFile } = require('../../src/media/describe');

const chunk = (fourcc, payload) => {
    const header = Buffer.alloc(8);
    header.write(fourcc, 0, 'latin1');
    header.writeUInt32LE(payload.length, 4);
    return Buffer.concat([header, payload, Buffer.alloc(payload.length % 2)]);
};
const webp = (...chunks) => Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP', 'latin1'), ...chunks]);

test('describeWebp lists the chunks and shows the EXIF text', () => {
    const json = Buffer.from('II*\0{"sticker-pack-id":"abc","has-sound":1}');
    const text = describeWebp(webp(chunk('VP8X', Buffer.alloc(10)), chunk('ANMF', Buffer.alloc(16)), chunk('ANMF', Buffer.alloc(16)), chunk('EXIF', json)));
    assert.match(text, /chunks=VP8X,ANMFx2,EXIF/);
    assert.match(text, /EXIF\(\d+\): .*"has-sound":1/);
});

test('describeOpus reads channels, rate, duration and tags', () => {
    const head = Buffer.alloc(19);
    head.write('OpusHead');
    head[8] = 1;
    head[9] = 1;
    head.writeUInt16LE(312, 10);
    head.writeUInt32LE(48000, 12);
    const text = (value) => { const length = Buffer.alloc(4); length.writeUInt32LE(value.length); return Buffer.concat([length, Buffer.from(value)]); };
    const count = Buffer.alloc(4);
    count.writeUInt32LE(1);
    const page = (granule) => { const p = Buffer.alloc(27); p.write('OggS'); p.writeBigInt64LE(BigInt(granule), 6); return p; };
    const file = Buffer.concat([page(0), head, page(0), Buffer.from('OpusTags'), text('libopus'), count, text('encoder=x'), page(48000 * 2 + 312)]);
    const line = describeOpus(file);
    assert.match(line, /channels=1 preSkip=312 inputRate=48000/);
    assert.match(line, /duration=2\.00s pages=3 vendor=libopus tags=encoder=x/);
});

test('describePackFile never throws', () => {
    assert.equal(describePackFile('a.opus', Buffer.from('junk')), 'no OpusHead');
    assert.equal(typeof describePackFile('a.webp', Buffer.from('x')), 'string');
    assert.equal(describePackFile('a.bin', Buffer.alloc(3)), '');
});
