'use strict';

/**
 * Minimal console logger. Every line looks like `[HH:MM:SS] [TAG] message`,
 * which keeps the output easy to grep while debugging a conversion.
 *
 * With a log file set (`LOG_FILE`, or `debug.log` under `DEBUG=1`) the same lines are also appended
 * to it, so a whole session can be sent without copying from the console. Login codes never go to the file.
 */

const fs = require('node:fs');
const path = require('node:path');

/** A log file above this size is moved to `<file>.old` when the bot starts. */
const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** @type {string | null} */
let logFile = null;

const timestamp = () => new Date().toLocaleTimeString('en-GB', { hour12: false });

/**
 * @param {string} tag Short category, e.g. `IN`, `OUT`, `STEP`, `ERR`.
 * @param {string} message
 */
function log(tag, message) {
    const line = `[${timestamp()}] [${tag}] ${message}`;
    console.log(line);
    if (tag !== 'LOGIN') appendToFile(line);
}

/**
 * Prints a multi-line debug dump to the console and to the log file.
 *
 * @param {string} text
 */
function dump(text) {
    console.log(text);
    appendToFile(text);
}

/** @param {string} text */
function appendToFile(text) {
    if (!logFile) return;
    try { fs.appendFileSync(logFile, `${text}\n`); } catch { /* a full disk must not stop the bot */ }
}

/**
 * Starts writing the log to `file`. An old file above {@link MAX_LOG_BYTES} is kept as `<file>.old`.
 *
 * @param {string | null} file `null` stops writing.
 */
function setLogFile(file) {
    logFile = file;
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
        if (fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.old`);
    } catch { /* no file yet */ }
    appendToFile(`\n===== ${new Date().toISOString()} bot started =====`);
}

/**
 * @param {number} bytes
 * @returns {string} Size rounded to kilobytes, e.g. `"412 KB"`.
 */
function formatKb(bytes) {
    return `${Math.round(bytes / 1024)} KB`;
}

/**
 * libsignal (used by Baileys) prints whole Signal sessions, private keys included,
 * through `console.info` whenever it closes a session. Those lines are dropped so
 * that secrets never end up in a log someone copies into an issue or a chat.
 */
function silenceSignalSessionDumps() {
    const original = console.info.bind(console);
    console.info = (...args) => {
        if (typeof args[0] === 'string' && args[0].startsWith('Closing')) return;
        original(...args);
    };
}

module.exports = { log, dump, setLogFile, formatKb, silenceSignalSessionDumps };
