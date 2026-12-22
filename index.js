#!/usr/bin/env node
'use strict';

/**
 * Entry point of the WhatsApp sound sticker bot.
 * See README.md for setup and configuration.
 */

const { main } = require('./src/main');

/**
 * `send` queues files for a running bot instead of starting a second one. It is
 * looked for in argv[1] and argv[2] because a standalone executable does not
 * place its own path in the same slot as `node index.js` does.
 */
const sendAt = process.argv.findIndex((arg, index) => index >= 1 && index <= 2 && arg === 'send');
if (sendAt !== -1) {
    require('./src/cli-send').run(process.argv.slice(sendAt + 1))
        .then((code) => process.exit(code))
        .catch((error) => {
            console.error(`Error: ${error && error.message ? error.message : error}`);
            process.exit(1);
        });
} else {
    start();
}

/**
 * When the standalone executable is started with a double click, its console
 * window closes as soon as the process exits. Waiting for Enter keeps fatal
 * errors readable.
 */
function waitForEnterIfStandalone() {
    let standalone = false;
    try { standalone = require('node:sea').isSea(); } catch { /* not available on this Node version */ }
    if (!standalone || !process.stdin.isTTY) return Promise.resolve();
    process.stdout.write('\nPress Enter to close...');
    return new Promise((resolve) => process.stdin.once('data', resolve));
}

function start() {
    main().catch(async (error) => {
        console.error(`\nFatal error: ${error && error.message ? error.message : error}`);
        await waitForEnterIfStandalone();
        process.exit(1);
    });
}
