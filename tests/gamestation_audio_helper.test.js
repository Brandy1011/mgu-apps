'use strict';

// The PCM helper's elastic queue (native/gamestation-audio/pcm_output.c, 0.4.0) against a libasound double with
// its own clock (gamestation_alsa_clock_mock.c): playback starts once the target is queued, a gap plays silence
// instead of an underrun, the rate control follows a device clock that runs fast, a burst is cut back to the
// target, every jump is smoothed, the old status keys stay, and the process ends only on EOF, SIGTERM or idle.
// The source is compiled with the host's cc; the shipped binary runs too where /lib has the MGU's loader path.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawn, spawnSync} = require('child_process');

const ROOT = path.join(__dirname, '..');
const SOURCE = path.join(ROOT, 'native/gamestation-audio/pcm_output.c');
const SHIPPED = path.join(ROOT, 'native/gamestation-audio/mgu-gamestation-audio');
const RATE = 48000, TARGET = RATE * 96 / 1000, CEILING = TARGET + RATE * 80 / 1000;
// A 440 Hz sine at 30 %: its steepest step between two samples is about 566.
const AMPLITUDE = 0.3 * 32767, SLOPE = 2 * Math.PI * 440 / RATE * AMPLITUDE;

function sine(first, count) {
    const out = Buffer.alloc(count * 4);
    for (let i = 0; i < count; i++) {
        const v = Math.round(AMPLITUDE * Math.sin(2 * Math.PI * 440 * (first + i) / RATE));
        out.writeInt16LE(v, i * 4);
        out.writeInt16LE(v, i * 4 + 2);
    }
    return out;
}

/** Feeds `plan` ([ms, 'play' | 'gap' | 'burst'], burst: ms of sound at once) in real time, then SIGTERM. */
function scenario(helper, mockDir, name, plan, extraEnv) {
    const out = path.join(mockDir, name + '.pcm');
    const env = Object.assign({}, process.env, {LD_LIBRARY_PATH: mockDir, GS_MOCK_OUT: out}, extraEnv || {});
    const child = spawn(helper, ['test-endpoint'], {env});
    let text = '', stderr = '', sent = 0, step = 0, stepStart = Date.now(), stepSent = 0;
    child.stdout.on('data', d => { text += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.stdin.on('error', () => {});
    const timer = setInterval(() => {
        const now = Date.now();
        if (step >= plan.length) { clearInterval(timer); child.kill('SIGTERM'); return; }
        const [ms, kind] = plan[step], elapsed = now - stepStart;
        if (kind === 'play') {
            const want = Math.floor(Math.min(elapsed, ms) * RATE / 1000) - stepSent;
            if (want > 0) { child.stdin.write(sine(sent, want)); sent += want; stepSent += want; }
        } else if (kind === 'burst' && !stepSent) {
            const count = ms * RATE / 1000;
            child.stdin.write(sine(sent, count));
            sent += count; stepSent = count;
        }
        if (kind === 'burst' || elapsed >= ms) { step++; stepStart = now; stepSent = 0; }
    }, 16);
    return new Promise(resolve => child.once('close', code => {
        clearInterval(timer);
        const reports = text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        const pcm = fs.existsSync(out) ? fs.readFileSync(out) : Buffer.alloc(0);
        let maxStep = 0;
        for (let i = 8; i < pcm.length; i += 4) maxStep = Math.max(maxStep, Math.abs(pcm.readInt16LE(i) - pcm.readInt16LE(i - 4)));
        resolve({name, code, stderr, sent, reports, final: reports[reports.length - 1], maxStep, frames: pcm.length / 4});
    }));
}

function check(result) {
    const {name, final, reports} = result;
    assert.ok(final, name + ': status lines');
    for (const key of ['bufferFrames', 'periodFrames', 'pendingFrames', 'underruns', 'droppedFrames', 'writtenFrames'])
        assert.ok(Number.isSafeInteger(final[key]) && final[key] >= 0, name + ': old key ' + key + ' (GameStation 0.17 and Video Hub read it)');
    assert.strictEqual(reports[0].state, 'priming', name + ': nothing plays before the target is queued');
    assert.strictEqual(final.targetFrames, TARGET);
    return result;
}

async function test() {
    if (process.platform !== 'linux' || process.arch !== 'x64') { console.log('skip: PCM helper tests need Linux x86-64'); return; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-pcm-'));
    try {
        const helper = path.join(dir, 'mgu-gamestation-audio');
        let built = spawnSync('cc', ['-std=c99', '-O2', '-Wall', '-Wextra', '-Werror', '-o', helper, SOURCE, '-ldl'], {encoding: 'utf8'});
        assert.strictEqual(built.status, 0, built.stderr);
        built = spawnSync('cc', ['-shared', '-fPIC', '-Wall', '-Werror', '-o', path.join(dir, 'libasound.so.2'),
            path.join(__dirname, 'gamestation_alsa_clock_mock.c')], {encoding: 'utf8'});
        assert.strictEqual(built.status, 0, built.stderr);

        const [steady, fast, gap, burst, xrun, idle] = await Promise.all([
            scenario(helper, dir, 'steady', [[2500, 'play']]),
            scenario(helper, dir, 'fast', [[8000, 'play']], {GS_MOCK_PPM: '1500'}),
            scenario(helper, dir, 'gap', [[1200, 'play'], [400, 'gap'], [1200, 'play']]),
            scenario(helper, dir, 'burst', [[1200, 'play'], [1000, 'burst'], [1200, 'play']]),
            scenario(helper, dir, 'xrun', [[1500, 'play']], {GS_MOCK_XRUN_FIRST: '1'}),
            scenario(helper, dir, 'idle', [[500, 'play'], [3000, 'gap']], {GAMESTATION_PCM_IDLE_MS: '400'}),
        ]).then(all => all.map(check));

        assert.strictEqual(steady.code, 0, 'SIGTERM ends cleanly');
        assert.strictEqual(steady.final.underruns + steady.final.starved + steady.final.droppedFrames + steady.final.silenceFrames, 0, 'steady: nothing lost');
        assert.ok(steady.final.writtenFrames >= steady.sent - CEILING, 'steady: all sound played (' + steady.final.writtenFrames + ' of ' + steady.sent + ')');
        assert.ok(steady.maxStep < SLOPE * 1.15, 'steady: the sine passes unchanged (' + steady.maxStep + ')');

        // The device clock runs 0.15 % fast: the resampling follows instead of running dry.
        assert.strictEqual(fast.final.underruns + fast.final.starved, 0, 'fast device: no gap');
        assert.ok(fast.final.ratePpm <= -700 && fast.final.ratePpm >= -3000, 'fast device: rate control follows (' + fast.final.ratePpm + ' ppm)');
        assert.ok(fast.maxStep < SLOPE * 1.15, 'fast device: no click (' + fast.maxStep + ')');

        // 400 ms without input: silence, no underrun, the process stays; then the sound continues.
        assert.strictEqual(gap.code, 0, 'gap: still running');
        assert.strictEqual(gap.final.underruns, 0, 'gap: no underrun');
        assert.strictEqual(gap.final.starved, 1, 'gap: one starved interval');
        assert.ok(gap.final.silenceFrames >= RATE / 4, 'gap: bridged with silence (' + gap.final.silenceFrames + ')');
        assert.ok(gap.final.writtenFrames >= gap.sent - CEILING, 'gap: the sound before and after it plays');
        assert.ok(gap.maxStep < SLOPE * 1.5, 'gap: faded out and in (' + gap.maxStep + ')');

        // A second at once: cut back to the target instead of a second more latency; the jump is smoothed.
        assert.ok(burst.final.droppedFrames >= RATE / 2, 'burst: dropped (' + burst.final.droppedFrames + ')');
        assert.strictEqual(burst.final.underruns + burst.final.starved, 0, 'burst: no gap');
        assert.ok(burst.final.queuedFrames + burst.final.pendingFrames <= CEILING, 'burst: latency back under the ceiling');
        assert.ok(burst.maxStep < SLOPE * 1.5, 'burst: jump smoothed (' + burst.maxStep + ')');

        assert.strictEqual(xrun.final.underruns, 1, 'xrun: recovered once');
        assert.ok(xrun.final.writtenFrames > 0 && xrun.final.starved === 0, 'xrun: plays after recovery');

        assert.strictEqual(idle.code, 1, 'idle: ends after the idle limit');
        assert.ok(/PCM input idle/.test(idle.stderr), 'idle: says why');

        // The shipped binary (glibc 2.17, interpreter /lib/ld-linux-x86-64.so.2) behaves the same.
        if (fs.existsSync('/lib/ld-linux-x86-64.so.2')) {
            const shipped = check(await scenario(SHIPPED, dir, 'shipped', [[800, 'play'], [300, 'gap'], [800, 'play']]));
            assert.strictEqual(shipped.code, 0);
            assert.strictEqual(shipped.final.underruns, 0);
            assert.strictEqual(shipped.final.starved, 1, 'shipped binary: gap bridged');
            assert.ok(shipped.final.silenceFrames > 0 && shipped.maxStep < SLOPE * 1.5);
        } else console.log('note: /lib/ld-linux-x86-64.so.2 missing, shipped binary not run');
        console.log('ok: PCM helper primes, bridges gaps with silence, follows a fast device clock, cuts bursts, smooths jumps (' +
            'fast device ' + fast.final.ratePpm + ' ppm, gap ' + gap.final.silenceFrames + ' frames of silence)');
    } finally {
        fs.readdirSync(dir).forEach(n => fs.unlinkSync(path.join(dir, n)));
        fs.rmdirSync(dir);
    }
}

if (require.main === module) test().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = {test};
