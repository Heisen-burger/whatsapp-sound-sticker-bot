'use strict';

/**
 * Outbox: how a second process hands videos to the running bot.
 *
 * The bot owns the WhatsApp session, so the `send` command cannot open its own
 * connection. It drops a job folder into the outbox instead and the bot picks it up:
 *
 *   outbox/<id>/job.json + the files   waiting
 *   outbox/.run-<id>/                  claimed by the bot (rename is atomic)
 *   outbox/.results/<id>.json          outcome, read by `send --wait`
 *
 * A job folder is built as `.tmp-<id>` and renamed to `<id>` when complete, so the
 * bot never reads a half-copied job. No network port is involved: whoever can write
 * to the folder can queue a job, nobody else can.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { log } = require('./logger');
const { describeError } = require('./retry');

const JOB_FILE = 'job.json';
const RESULTS_DIR = '.results';
const KEEP_RESULTS = 50;
/** Unfinished `.tmp-` folders older than this are leftovers of a crashed `send`. */
const STALE_TMP_MS = 60 * 60_000;

/** @returns {string} Sortable by creation time. */
const newJobId = () => `${String(Date.now()).padStart(13, '0')}-${crypto.randomBytes(3).toString('hex')}`;

/**
 * Copies `files` into a new job and publishes it. Called by the `send` command.
 *
 * @param {string} outboxDir
 * @param {{ to: string, name?: string | null, files: string[] }} job
 * @returns {string} Job id.
 */
function submitJob(outboxDir, { to, name = null, files }) {
    const id = newJobId();
    const tmp = path.join(outboxDir, `.tmp-${id}`);
    fs.mkdirSync(tmp, { recursive: true });
    try {
        const stored = files.map((file, index) => {
            const target = `${String(index + 1).padStart(3, '0')}-${path.basename(file)}`;
            fs.copyFileSync(file, path.join(tmp, target));
            return target;
        });
        fs.writeFileSync(path.join(tmp, JOB_FILE), JSON.stringify({ version: 1, to, name, files: stored, createdAt: new Date().toISOString() }));
        fs.renameSync(tmp, path.join(outboxDir, id));
    } catch (error) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw error;
    }
    return id;
}

/**
 * @param {string} outboxDir
 * @param {string} id
 * @returns {any | null} The result written by the bot, or `null` while the job is not finished.
 */
function readResult(outboxDir, id) {
    try {
        return JSON.parse(fs.readFileSync(path.join(outboxDir, RESULTS_DIR, `${id}.json`), 'utf8'));
    } catch {
        return null;
    }
}

/** @param {string} outboxDir @param {string} id @param {object} result */
function writeResult(outboxDir, id, result) {
    const dir = path.join(outboxDir, RESULTS_DIR);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, finishedAt: new Date().toISOString(), ...result }));
    const old = fs.readdirSync(dir).sort().slice(0, -KEEP_RESULTS);
    for (const file of old) fs.rmSync(path.join(dir, file), { force: true });
}

/**
 * Watches the outbox and hands each job to `onJob`.
 *
 * @param {object} options
 * @param {string} options.dir
 * @param {number} options.pollMs
 * @param {(job: { id: string, dir: string, to: string, name: string | null, files: string[] }) => Promise<object>} options.onJob
 *        Runs the job and returns its result (`status`, counts). A rejection is recorded as a failed job.
 * @param {() => boolean} [options.canTake] Asked before each claim. A job is claimed only when it can start at once:
 *        a claimed job that waited in a queue would be discarded as "interrupted" if the bot restarted meanwhile,
 *        and one claimed while WhatsApp is offline would time out.
 */
function createOutbox({ dir, pollMs, onJob, canTake = () => true }) {
    /** @type {NodeJS.Timeout | null} */
    let timer = null;
    let stopped = false;

    /** Jobs found running at start-up died with the previous process; resending them could duplicate stickers. */
    function recoverAfterCrash() {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const full = path.join(dir, entry.name);
            if (entry.name.startsWith('.run-')) {
                writeResult(dir, entry.name.slice('.run-'.length), { status: 'failed', error: 'the bot stopped while this job was running; send it again' });
                fs.rmSync(full, { recursive: true, force: true });
                log('OUTBOX', `${entry.name} was interrupted by a restart and was discarded`);
            } else if (entry.name.startsWith('.tmp-') && Date.now() - fs.statSync(full).mtimeMs > STALE_TMP_MS) {
                fs.rmSync(full, { recursive: true, force: true });
            }
        }
    }

    /** @param {string} id */
    async function runClaimed(id) {
        const claimed = path.join(dir, `.run-${id}`);
        let outcome;
        try {
            const spec = JSON.parse(fs.readFileSync(path.join(claimed, JOB_FILE), 'utf8'));
            if (!spec || typeof spec.to !== 'string' || !Array.isArray(spec.files)) throw new Error('malformed job.json');
            log('OUTBOX', `job ${id}: ${spec.files.length} file(s) to ${spec.to}`);
            outcome = await onJob({ id, dir: claimed, to: spec.to, name: spec.name || null, files: spec.files.map(String) });
        } catch (error) {
            log('ERR', `outbox job ${id} failed: ${describeError(error)}`);
            outcome = { status: 'failed', error: error && error.message ? error.message : 'unknown error' };
        } finally {
            fs.rmSync(claimed, { recursive: true, force: true });
        }
        writeResult(dir, id, outcome);
        log('OUTBOX', `job ${id}: ${outcome.status}`);
    }

    /** Claims every waiting job and starts it. */
    function tick() {
        if (stopped) return;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (error) {
            log('ERR', `cannot read the outbox ${dir}: ${describeError(error)}`);
            return;
        }
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
            if (!canTake()) return;
            if (!fs.existsSync(path.join(dir, entry.name, JOB_FILE))) continue;
            try {
                fs.renameSync(path.join(dir, entry.name), path.join(dir, `.run-${entry.name}`));
            } catch {
                continue;
            }
            runClaimed(entry.name).catch((error) => log('ERR', `outbox job ${entry.name}: ${describeError(error)}`));
        }
    }

    return {
        start() {
            fs.mkdirSync(dir, { recursive: true });
            recoverAfterCrash();
            timer = setInterval(tick, pollMs);
            timer.unref();
            tick();
            log('OUTBOX', `watching ${dir}`);
        },
        stop() {
            stopped = true;
            if (timer) clearInterval(timer);
        },
        tick
    };
}

module.exports = { submitJob, readResult, writeResult, createOutbox };
