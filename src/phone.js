'use strict';

/**
 * Digits of a phone number in international format, or `null` when it cannot be one.
 * Accepts `+39 333 123 4567`, `0039-333-1234567`, `(39) 3331234567`.
 *
 * @param {string} raw
 * @returns {string | null}
 */
function normalizeNumber(raw) {
    let digits = String(raw || '').replace(/[\s().-]/g, '').replace(/^\+/, '');
    if (!/^\d+$/.test(digits)) return null;
    digits = digits.replace(/^00/, '');
    return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

module.exports = { normalizeNumber };
