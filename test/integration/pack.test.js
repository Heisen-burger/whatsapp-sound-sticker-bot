'use strict';

/**
 * Sticker pack from a zip with real FFmpeg. Kept apart from media.test.js: that file
 * runs inside the Docker image without node_modules, so it can only load modules
 * that need no packages.
 * Skipped automatically when FFmpeg is not installed.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zipSync } = require('fflate');
const { runFfmpeg, assertFfmpegReady } = require('../../src/media/ffmpeg');
const { inspectAudio } = require('../../src/media/probe');
const { parseWebp } = require('../../src/media/webp');
const { extractVideos } = require('../../src/zip');
const { sendStickerPack } = require('../../src/pack');
const { makeSoundSticker } = require('../../src/handlers');

const MAX_BYTES = 500 * 1024;
let ffmpegError = null;
let dir;

test.before(async () => {
    try { await assertFfmpegReady(); } catch (error) { ffmpegError = error.message; return; }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-it-'));
});
test.after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

/** Generates a test-pattern video with a sine tone (or no audio). */
async function makeVideo(name, seconds, { audio = true } = {}) {
    const file = path.join(dir, name);
    await runFfmpeg([
        '-f', 'lavfi', '-i', `testsrc2=size=640x360:rate=30:duration=${seconds}`,
        ...(audio ? ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-c:a', 'aac'] : []),
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-shortest', file
    ]);
    return file;
}

test('a zip of videos becomes a pack: good videos are sent, the silent one is skipped and named', async (t) => {
    if (ffmpegError) return t.skip(ffmpegError);
    const zip = zipSync({
        '1-first.mp4': new Uint8Array(fs.readFileSync(await makeVideo('p1.mp4', 2))),
        '2-silent.mp4': new Uint8Array(fs.readFileSync(await makeVideo('p2.mp4', 2, { audio: false }))),
        '3-third.mp4': new Uint8Array(fs.readFileSync(await makeVideo('p3.mp4', 2))),
        'readme.txt': new Uint8Array(4)
    });
    const extracted = extractVideos(zip, { maxEntries: 30, maxUncompressedBytes: 50_000_000 });
    assert.equal(extracted.videos.length, 3);

    const sent = [];
    const texts = [];
    const config = {
        saveOutputs: false, outputsDir: '', keepOutputs: 5, packSendDelayMs: 0, maxSeconds: 25, maxFrames: 250,
        maxStickerBytes: MAX_BYTES, audioKbps: 32, audioLeadMs: 100, debug: false
    };
    const result = await sendStickerPack({ connection: {}, config }, 'chat@s.whatsapp.net',
        extracted.videos.map((v) => ({ name: v.name, data: v.data })), { name: 'Test pack' }, {
            makeSticker: makeSoundSticker,
            sendSticker: async (connection, chat, files) => {
                sent.push({ webp: parseWebp(fs.readFileSync(files.webpPath)), audio: await inspectAudio(files.oggPath) });
            },
            sendMessage: async (connection, chat, text) => { texts.push(text); }
        });

    assert.equal(result.sent, 2);
    assert.deepEqual(result.failed.map((f) => f.name), ['2-silent.mp4']);
    for (const { webp, audio } of sent) assert.ok(Math.abs(audio.duration - webp.duration) < 0.05);
    assert.match(texts.at(-1), /2 of 3 stickers sent\.\nSkipped 2-silent\.mp4: That video has no audio/);
}, { timeout: 120_000 });

test('a converted sticker keeps its animation after the pack metadata is written', async (t) => {
    if (ffmpegError) return t.skip(ffmpegError);
    const { convertToSticker } = require('../../src/media/sticker');
    const { setStickerMetadata } = require('../../src/media/webp-exif');
    const file = path.join(dir, 'meta.webp');
    await convertToSticker(await makeVideo('meta.mp4', 2), file, 2, { maxBytes: MAX_BYTES, maxFrames: 250 });
    const before = fs.readFileSync(file);
    const after = setStickerMetadata(before, { 'sound-sha256': 'x' });
    assert.deepEqual(parseWebp(after), parseWebp(before));
});
