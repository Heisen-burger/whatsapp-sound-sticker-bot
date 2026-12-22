'use strict';

/**
 * `send` command: queues videos (or zips of videos) from this computer so the
 * running bot sends them as a sticker pack to a phone number.
 *
 *   node index.js send --to 393331234567 [--name "My pack"] [--wait] clip1.mp4 clips.zip
 */

const fs = require('node:fs');
const path = require('node:path');
const { loadEnvFile, loadConfig } = require('./config');
const { submitJob, readResult } = require('./outbox');
const { normalizeNumber } = require('./phone');
const { isVideoName, isZipName } = require('./zip');

const USAGE = `Usage: sound-sticker-bot send --to <number> [--name "Pack name"] [--wait] [--timeout <seconds>] <video|zip>...

Queues the files so the running bot sends them as sound stickers to <number>
(international format, digits only: 393331234567). Zips are opened and every
video inside becomes a sticker. The bot must be running; it picks the job up
within a few seconds, or when it next starts.

  --to <number>     recipient (required)
  --name <text>     pack name shown in the intro message
  --wait            wait for the bot to finish and print the outcome
  --timeout <s>     how long --wait waits (default 1800)
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {string[]} args
 * @returns {{ to: string | null, name: string | null, wait: boolean, timeoutSeconds: number, files: string[], help: boolean }}
 */
function parseArgs(args) {
    const parsed = { to: null, name: null, wait: false, timeoutSeconds: 1800, files: [], help: false };
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--help' || arg === '-h') parsed.help = true;
        else if (arg === '--wait') parsed.wait = true;
        else if (arg === '--to') parsed.to = args[++i] ?? null;
        else if (arg === '--name') parsed.name = args[++i] ?? null;
        else if (arg === '--timeout') parsed.timeoutSeconds = Number(args[++i]) || parsed.timeoutSeconds;
        else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
        else parsed.files.push(arg);
    }
    return parsed;
}

/**
 * @param {string[]} args Arguments after `send`.
 * @param {{ cwd?: string, out?: (line: string) => void }} [io]
 * @returns {Promise<number>} Process exit code.
 */
async function run(args, { cwd = process.cwd(), out = console.log } = {}) {
    let options;
    try {
        options = parseArgs(args);
    } catch (error) {
        out(`${error.message}\n\n${USAGE}`);
        return 2;
    }
    if (options.help) {
        out(USAGE);
        return 0;
    }

    const digits = normalizeNumber(options.to || '');
    if (!digits) {
        out(`--to needs a number in international format, for example 393331234567.\n\n${USAGE}`);
        return 2;
    }
    if (options.files.length === 0) {
        out(`Give at least one video or zip.\n\n${USAGE}`);
        return 2;
    }
    const files = options.files.map((file) => path.resolve(cwd, file));
    for (const file of files) {
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
            out(`${file} is not a file.`);
            return 2;
        }
        if (!isVideoName(file) && !isZipName(file)) {
            out(`${path.basename(file)} is not a video or a zip.`);
            return 2;
        }
    }

    loadEnvFile(path.join(cwd, '.env'));
    const config = loadConfig(process.env, cwd);
    const id = submitJob(config.outboxDir, { to: digits, name: options.name, files });
    out(`Queued job ${id}: ${files.length} file(s) for ${digits}.`);
    if (!options.wait) return 0;

    out('Waiting for the bot...');
    const deadline = Date.now() + options.timeoutSeconds * 1000;
    while (Date.now() < deadline) {
        const result = readResult(config.outboxDir, id);
        if (result) {
            if (result.status === 'failed') {
                out(`Failed: ${result.error}`);
                return 1;
            }
            out(`Sent ${result.sent} of ${result.total} stickers.`);
            for (const failure of result.failed || []) out(`  skipped ${failure.name}: ${failure.reason}`);
            return result.failed && result.failed.length ? 1 : 0;
        }
        await sleep(1000);
    }
    out('Still waiting. Is the bot running? The job stays queued and will be sent when it is.');
    return 1;
}

module.exports = { USAGE, parseArgs, run };
