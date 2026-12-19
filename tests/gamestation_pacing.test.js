'use strict';

// Frame pacing of the native emulator child (retro_core.js): a late frame is caught up with frames run without
// a picture instead of slowing the game down, and only a long stall restarts the clock. A small stand-in child
// speaks the helper protocol and stalls on chosen frames; it logs the first pad word of every request.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {RetroGame, helperCapabilities, helperCanSkip, mask, SKIP_VIDEO, MAX_SKIP} = require('../apps/mgu_gamestation/retro_core');

const CHILD = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const stalls = {};
String(process.env.GS_FAKE_STALLS || '').split(',').filter(Boolean).forEach(p => { const [f, ms] = p.split(':'); stalls[f] = +ms; });
const log = process.env.GS_FAKE_LOG;
let buf = Buffer.alloc(0), started = false, frame = 0;
const sleep = ms => { const end = Date.now() + ms; while (Date.now() < end); };
function header(words) { const b = Buffer.alloc(24); words.forEach((w, i) => b.writeUInt32LE(w >>> 0, i * 4)); return b; }
process.stdin.on('data', part => {
    buf = Buffer.concat([buf, part]);
    if (!started) {
        if (buf.length < 8) return;
        const rom = buf.readUInt32LE(0), save = buf.readUInt32LE(4);
        if (buf.length < 8 + rom + save) return;
        buf = buf.subarray(8 + rom + save);
        started = true;
        process.stdout.write(header([1, 60000, 48000, 0, 0, 0]));
    }
    while (buf.length >= 8) {
        const word = buf.readUInt32LE(0);
        buf = buf.subarray(8);
        frame++;
        fs.appendFileSync(log, word + '\\n');
        if (stalls[frame]) sleep(stalls[frame]);
        const skip = word >= 0x80000000;
        const pcm = Buffer.alloc(800 * 4);
        process.stdout.write(Buffer.concat([header([2, skip ? 0 : 2, skip ? 0 : 2, 800, 0, 0]), skip ? Buffer.alloc(0) : Buffer.alloc(16, 255), pcm]));
    }
});
`;

function run(dir, opts) {
    const child = path.join(dir, 'fake-helper'), log = path.join(dir, 'requests-' + opts.name + '.log');
    fs.writeFileSync(child, CHILD, {mode: 0o755});
    try { fs.unlinkSync(log); } catch (_) { /* fresh */ }
    let game, frames = 0, painted = 0, first = 0;
    return new Promise((resolve, reject) => {
        game = new RetroGame('snes', Buffer.alloc(1024), () => { painted++; }, {
            name: 'test.sfc', helper: child, canSkip: opts.canSkip, env: {GS_FAKE_STALLS: opts.stalls || '', GS_FAKE_LOG: log},
            canRun: () => true, pads: () => [{a: true}, {}],
            onError: message => reject(new Error(message)),
            onFrame: () => {
                if (!first) first = Date.now();
                frames++;
                if (Date.now() - first >= opts.ms) resolve();
            },
        });
        game.tick();
    }).then(() => {
        game.stop();
        const words = fs.readFileSync(log, 'utf8').trim().split('\n').map(Number);
        return {frames, painted, words, pacing: game.pacing(), elapsed: Date.now() - first};
    }, error => { game.stop(); throw error; });
}

async function test() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-pacing-'));
    try {
        // The helper itself says what it understands (`--capabilities`); component.json is not installed with it.
        const fake = (name, body) => { const file = path.join(dir, name); fs.writeFileSync(file, '#!/bin/sh\n' + body + '\n', {mode: 0o755}); return file; };
        const old = fake('old-helper', '[ "$#" -eq 3 ] || exit 2');
        const capable = fake('new-helper', '[ "$1" = --capabilities ] && echo "skip-video md-sms-gg" && exit 0; exit 2');
        assert.deepStrictEqual(helperCapabilities(old), [], 'an old helper exits 2 without output');
        assert.strictEqual(helperCanSkip(old), false);
        assert.deepStrictEqual(helperCapabilities(capable), ['skip-video', 'md-sms-gg']);
        assert.strictEqual(helperCanSkip(capable), true);
        assert.strictEqual(helperCanSkip(path.join(dir, 'missing')), false, 'no helper, no capabilities');
        const bundled = path.join(__dirname, '../native/gamestation-retro/mgu-gamestation-retro');
        assert.deepStrictEqual(helperCapabilities(bundled), ['skip-video', 'md-sms-gg', 'consoles-0.7'], 'the bundled helper answers');
        for (const [helper, expected] of [[old, false], [capable, true]]) {
            const game = new RetroGame('snes', Buffer.alloc(0), () => {}, {name: 'x.sfc', helper, canRun: () => false, onError: () => {}});
            game.stop();
            assert.strictEqual(game.canSkip, expected, 'detected from the helper when not given');
        }
        assert.strictEqual(SKIP_VIDEO, 0x80000000);
        assert.ok(mask({a: true, b: true, start: true, select: true, up: true}, 'sms') === (256 | 2048 | 8 | 16), 'SMS/GG buttons 1, 2, Start');

        // Steady: every frame on time, all with a picture, about 60 a second.
        const steady = await run(dir, {name: 'steady', ms: 1000, canSkip: true});
        assert.ok(steady.frames >= 54 && steady.frames <= 64, 'steady 60 FPS (' + steady.frames + ')');
        assert.strictEqual(steady.pacing.resyncs, 0);
        // A 75 ms stall (four and a half frames) is caught up with frames without a picture, at most MAX_SKIP in a row.
        const stall = await run(dir, {name: 'stall', ms: 1000, canSkip: true, stalls: '20:75'});
        const flags = stall.words.map(w => w >= 0x80000000);
        assert.ok(stall.pacing.skipped >= 2 && stall.pacing.skipped <= 6, 'late frames skip their picture (' + stall.pacing.skipped + ')');
        assert.strictEqual(flags.filter(Boolean).length, stall.pacing.skipped, 'the flag is in the first pad word');
        assert.ok(flags.slice(0, 20).every(f => !f), 'no skipping before the stall');
        let run3 = 0;
        flags.forEach(f => { run3 = f ? run3 + 1 : 0; assert.ok(run3 <= MAX_SKIP, 'at most ' + MAX_SKIP + ' in a row'); });
        assert.ok(stall.words.every(w => (w & 0xffff) === mask({a: true}, 'snes')), 'pad bits unchanged');
        assert.strictEqual(stall.pacing.resyncs, 0, 'caught up, clock kept');
        assert.ok(stall.frames >= 54, 'the game keeps its speed through the stall (' + stall.frames + ' frames in 1 s)');
        assert.strictEqual(stall.painted, stall.frames - stall.pacing.skipped, 'frames without a picture paint nothing');
        // A stall of 15 frames restarts the clock instead of racing through the backlog.
        const long = await run(dir, {name: 'long', ms: 600, canSkip: true, stalls: '10:250'});
        assert.strictEqual(long.pacing.resyncs, 1, 'clock restarted once');
        assert.ok(long.pacing.skipped <= MAX_SKIP, 'no burst after a restart');
        // An old helper (before 0.6.1) gets no flag, but late frames still follow at once instead of slowing down.
        const older = await run(dir, {name: 'old', ms: 1000, canSkip: false, stalls: '20:75'});
        assert.ok(older.words.every(w => w < 0x80000000), 'never the flag for an old helper');
        assert.strictEqual(older.pacing.resyncs, 0);
        assert.ok(older.frames >= 54, 'old helper keeps its speed too (' + older.frames + ')');
        console.log('ok: native frame pacing catches up with frames without a picture, restarts only after a long stall');
    } finally {
        fs.readdirSync(dir).forEach(n => fs.unlinkSync(path.join(dir, n)));
        fs.rmdirSync(dir);
    }
}

if (require.main === module) test().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = {test};
