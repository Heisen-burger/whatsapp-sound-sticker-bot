'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeNumber } = require('../../src/phone');

test('normalizeNumber accepts common international formats', () => {
    assert.equal(normalizeNumber('+39 333 123 4567'), '393331234567');
    assert.equal(normalizeNumber('0039-333-1234567'), '393331234567');
    assert.equal(normalizeNumber('(39) 3331234567'), '393331234567');
    assert.equal(normalizeNumber('393331234567'), '393331234567');
});

test('normalizeNumber rejects things that are not a number', () => {
    for (const bad of ['', null, undefined, 'abc', '12345', '+0123456789', '12345678901234567', '39333@s.whatsapp.net', '3331234567;rm']) {
        assert.equal(normalizeNumber(bad), null, String(bad));
    }
});
