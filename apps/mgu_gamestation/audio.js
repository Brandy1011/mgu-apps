'use strict';

const {spawn, execFile} = require('child_process');
const fs = require('fs');
const path = require('path');

const RATE = 48000;
const BUFFER_MS = 64;
const STOP_MS = 120;
const MAX_ATTEMPTS = 4;
// The stream stays open through gaps: the helper (0.4.0) queues about 96 ms, plays silence through a gap
// and follows the clocks with a small rate correction. After GAP_MS without a block only the resampler
// starts afresh. Unread bytes at the socket beyond BACKLOG_BYTES (the service stalled): this block goes.
const GAP_MS = 120, BACKLOG_BYTES = RATE * 4 / 5;
// Pause, game menu, another page: route and stream stay this long (the helper plays silence), so the game
// sound is back at once instead of after a new SmartX connection; then the radio gets the speakers back.
const HOLD_MS = 10000;
// A helper that ended on its own because no PCM came (0.3.x after 160 ms, 0.4.0 after 30 s): not a fault,
// the next block starts it again on the same route.
const IDLE_EXIT = /PCM input (timed out|idle)/;
// SmartX can take a few seconds to open and negotiate (the car answers through its audio daemon).
const PROBE_MS = 5000, OPEN_MS = 6000;
const HELPER = '/var/opt/mgu-gamestation-audio/current/mgu-gamestation-audio';
const MAX_PENDING = RATE * 4 / 25;
// Game sound for a paired phone (Settings > Game Audio Output > Paired phone only): 24 kHz stereo S16_LE
// over the controller WebSocket. Auto plays through the car's speakers instead (audio_route.js).
const PHONE_RATE = 24000;
const {readFrontSource} = require('./audio_route');
const {serviceUp, spawnService, probeService} = require('./audio_socket');

// Core rate -> 48 kHz with cubic (Catmull-Rom) interpolation instead of linear: less dull and fewer mirror
// tones (a 10 kHz tone from a 32 kHz core lost about 3 dB before). It reads two samples on each side, so the
// output runs two input samples behind; the last HISTORY samples carry over to the next block.
const HISTORY = 4;
function cubic(a, b, c, d, t) { return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a))); }

class PcmConverter {
    constructor() { this.reset(); }
    reset() { this.rate = 0; this.position = 0; this.historyLeft = this.historyRight = null; }
    convert(block, volume) {
        const left = block.left, right = block.right || left, rate = block.rate;
        if (!left || !left.length || left.length !== right.length || left.length > 4096 ||
            !Number.isFinite(rate) || rate < 8000 || rate > 192000) throw new Error('Invalid emulator PCM block');
        if (this.rate !== rate || !this.historyLeft) {
            this.rate = rate; this.position = HISTORY - 2;
            this.historyLeft = new Float32Array(HISTORY).fill(left[0]);
            this.historyRight = new Float32Array(HISTORY).fill(right[0]);
        }
        const l = new Float32Array(HISTORY + left.length), r = new Float32Array(HISTORY + left.length);
        l.set(this.historyLeft); l.set(left, HISTORY);
        r.set(this.historyRight); r.set(right, HISTORY);
        // Some cores assemble a variable number of PCM samples per video frame.
        // Export exactly that frame's duration without joining stale blocks.
        const out = block.frameSamples ? this.convertFrame(l, r, left.length, block.frameSamples, volume) : this.convertStream(l, r, rate / RATE, volume);
        this.historyLeft = l.slice(l.length - HISTORY);
        this.historyRight = r.slice(r.length - HISTORY);
        if (!block.frameSamples) this.position -= left.length;
        return out;
    }
    convertStream(l, r, step, volume) {
        const last = l.length - 3;
        const out = new Int16Array(Math.max(0, Math.ceil((last + 1 - this.position) / step)) * 2);
        let n = 0, position = this.position;
        while (position < last + 1 && n < out.length) {
            const i = Math.floor(position), t = position - i;
            out[n++] = clip(cubic(l[i - 1], l[i], l[i + 1], l[i + 2], t) * volume);
            out[n++] = clip(cubic(r[i - 1], r[i], r[i + 1], r[i + 2], t) * volume);
            position += step;
        }
        this.position = position;
        return Buffer.from(out.buffer, 0, n * 2);
    }
    convertFrame(l, r, length, count, volume) {
        if (!Number.isInteger(count) || count < 1 || count > 1920) throw new Error('Invalid frame PCM duration');
        const out = new Int16Array(count * 2), step = length / count;
        for (let k = 0; k < count; k++) {
            // The frame's samples end exactly at its last one (two behind, as in the stream).
            const position = (k + 1) * step + HISTORY - 3;
            const i = Math.min(l.length - 3, Math.floor(position)), t = position - i;
            out[2 * k] = clip(cubic(l[i - 1], l[i], l[i + 1], l[i + 2], t) * volume);
            out[2 * k + 1] = clip(cubic(r[i - 1], r[i], r[i + 1], r[i + 2], t) * volume);
        }
        return Buffer.from(out.buffer);
    }
}

function clip(sample) { return Math.round(Math.max(-1, Math.min(1, sample)) * 32767) || 0; }

function readDevice(dir) {
    try {
        const file = path.join(dir, 'audio-device.txt');
        if (fs.statSync(file).size > 180) return '';
        const value = fs.readFileSync(file, 'utf8').trim();
        return /^[a-zA-Z0-9][a-zA-Z0-9_.,:+-]{0,159}$/.test(value) ? value : '';
    } catch (_) { return ''; }
}

/** 48 kHz stereo S16_LE -> 24 kHz (pairs averaged). */
function halfRate(pcm) {
    const frames = pcm.length >> 3, out = Buffer.allocUnsafe(frames * 4);
    for (let i = 0; i < frames; i++) {
        const o = i * 8;
        out.writeInt16LE((pcm.readInt16LE(o) + pcm.readInt16LE(o + 4)) >> 1, i * 4);
        out.writeInt16LE((pcm.readInt16LE(o + 2) + pcm.readInt16LE(o + 6)) >> 1, i * 4 + 2);
    }
    return out;
}

/** A process per active playback interval. Closing it discards the pipe and PCM device queue. */
class AudioOutput {
    constructor(dataDir, options) {
        const opts = options || {};
        this.readDevice = opts.readDevice || (() => readDevice(dataDir));
        // The service (Store tool mgu-gamestation-audio 0.3.1) holds the SmartX group; without it the helper
        // runs as the app's own child (works only for endpoints the app's uid may open).
        this.spawn = opts.spawn || ((command, args, o) => serviceUp() ? spawnService('play', args[0]) : spawn(command, args, o));
        this.command = opts.command || HELPER;
        this.probe = opts.probe || (device => serviceUp() ? probeService(device, undefined, PROBE_MS) : new Promise((resolve, reject) => {
            execFile(this.command, ['--probe', device], {timeout: PROBE_MS, killSignal: 'SIGKILL', maxBuffer: 4096},
                (error, _, stderr) => error ? reject(new Error('ALSA endpoint: ' +
                    (String(stderr || '').trim().slice(-200) || error.message))) : resolve());
        }));
        this.now = opts.now || Date.now;
        this.onError = opts.onError || (() => {});
        this.converter = new PcmConverter();
        this.lastWrite = 0;
        this.child = null;
        this.closing = null;
        this.device = '';
        this.volume = 0;
        this.enabled = this.active = false;
        this.failed = false;
        this.dropped = this.underruns = this.deviceDrops = 0;
        this.closeTimer = null;
        this.holdUntil = 0;
        this.restarts = 0;
        this.error = '';
        this.router = opts.router || null;
        this.mode = this.router ? 'auto' : 'legacy';
        this.routeJob = null;
        this.generation = 0;
        this.retryAt = this.checkAt = this.failures = 0;
        this.received = this.queued = this.blocks = this.inputRate = this.written = 0;
        this.opened = false;
        this.readyTimer = null;
        this.waitForOpen = !!this.router;
        this.onState = opts.onState || (() => {});
        // {listening() -> bool, send(Buffer) -> bool}: a phone that asked for the game sound
        this.phone = opts.phone || null;
        this.phoneConverter = new PcmConverter();
        this.phoneCarry = Buffer.alloc(0);
        this.phoneSent = this.phoneDrops = this.phoneAt = 0;
    }
    /** The game sound goes to a phone: output "Paired phone only" and a phone has its sound on. */
    usingPhone() {
        return !!this.phone && this.mode === 'phone' && !!this.phone.listening();
    }
    configure(enabled, percent, mode) {
        const on = enabled === true, volume = Math.max(0, Math.min(1, Number(percent) / 100 || 0));
        const next = mode === 'off' || mode === 'legacy' || mode === 'phone' ? mode : this.router ? 'auto' : 'legacy';
        if (this.enabled !== on || this.mode !== next || (this.volume > 0) !== (volume > 0)) this.stop();
        this.enabled = on;
        this.mode = next;
        this.volume = volume;
    }
    setActive(active) {
        const want = active && this.enabled && !!this.volume && this.mode !== 'off';
        if (!want) {
            if (this.active && !this.holding()) this.stop();
            return;
        }
        this.holdUntil = 0;
        if (!this.active) {
            this.active = true;
            if (this.router) this.router.taken = false;     // a new play interval may take the car's speakers again
            this.device = this.mode === 'legacy' ? this.readDevice() : '';
            this.resetCounters();
            this.failed = false;
            this.retryAt = this.checkAt = this.failures = 0;
            this.error = this.mode === 'legacy' && !this.device ? 'No explicit ALSA device configured' : '';
        }
        if (this.router && this.mode === 'legacy' && this.failed && this.failures < MAX_ATTEMPTS && this.now() >= this.retryAt) this.failed = false;
        if (this.router) this.service();
    }
    /** Keep route and stream for `ms` (default HOLD_MS) while no PCM comes: a pause, the game menu, another page. */
    hold(ms) {
        if (!this.active || this.usingPhone()) return this.stop();
        this.holdUntil = this.now() + (ms === undefined ? HOLD_MS : ms);
        this.converter.reset();
        return this.routeJob || Promise.resolve();
    }
    holding() {
        if (!this.holdUntil) return false;
        if (this.now() < this.holdUntil) return true;
        this.holdUntil = 0;
        return false;
    }
    resetCounters() {
        this.received = this.queued = this.blocks = this.inputRate = this.written = 0;
        this.opened = false;
    }
    failLater(message) {
        if (this.error !== message) this.onError(message);
        this.error = message;
        this.failed = true;
        this.retryAt = this.now() + Math.min(15000, 1000 * Math.pow(2, Math.min(4, this.failures++)));
    }
    routeInfo() {
        return this.router && this.mode === 'auto' ? this.router.info : {state: this.mode === 'legacy' ? 'Legacy direct PCM' : 'Off'};
    }
    service() {
        if (this.holdUntil && !this.holding() && this.active) { this.stop(); return; }
        if (this.routeJob || this.closing || this.failures >= MAX_ATTEMPTS) return;
        const generation = this.generation;
        const valid = () => this.active && this.generation === generation;
        if (!this.active || this.mode !== 'auto' || this.usingPhone()) {
            if (this.router.owner && this.now() >= this.retryAt) this.runJob(() => this.router.release());
            return;
        }
        if (this.now() < this.retryAt || this.router.uncertain) return;
        if (this.device && this.now() < this.checkAt) return;
        this.runJob(async () => {
            if (this.device) {
                if (!await this.router.check()) throw new Error('BMW GameStation audio connection lost');
            } else {
                if (this.router.owner) await this.router.release();
                if (!valid()) return;
                const device = await this.router.acquire(valid, this.probe);
                if (!valid() || !device) return;
                this.device = device;
                this.failed = false;
                this.error = '';
                this.onState('BMW GameStation route connected');
            }
            this.checkAt = this.now() + 1500;
        });
    }
    runJob(work) {
        this.routeJob = Promise.resolve().then(work).catch(e => {
            this.device = '';
            this.router.info.state = 'Unavailable';
            this.closeChild();
            this.failLater(e.message);
            this.releaseAfterJob = true;
        }).then(async () => {
            if ((!this.active || this.mode !== 'auto' || this.releaseAfterJob) && this.router.owner) {
                try { await this.router.release(); }
                catch (e) { this.failLater(e.message); }
            }
            this.releaseAfterJob = false;
        }).then(() => { this.routeJob = null; });
        return this.routeJob;
    }
    acceptsPcm() {
        if (this.usingPhone()) return this.active;
        return this.active && !!this.device && this.enabled && !this.failed && !this.closing &&
            !(this.mode === 'legacy' && this.router && this.router.owner);
    }
    start() {
        const child = this.spawn(this.command, [this.device], {stdio: ['pipe', 'pipe', 'pipe']});
        this.child = child;
        child.pcmStats = null;
        if (this.waitForOpen || child.awaitStats) this.readyTimer = setTimeout(() => this.fail(child, 'ALSA setup timed out'), OPEN_MS);
        const startedAt = this.now();
        let report = '';
        child.on('error', e => this.fail(child, e.message));
        child.stdin.on('error', e => { if (e.code !== 'EPIPE') this.fail(child, e.message); });
        child.stdout.on('data', data => {
            if (this.child !== child && this.closing !== child) return;
            report += String(data);
            if (report.length > 4096) { report = ''; return; }
            const lines = report.split('\n');
            report = lines.pop();
            for (const line of lines) {
                try {
                    const stats = JSON.parse(line);
                    if (['bufferFrames', 'periodFrames', 'pendingFrames', 'underruns', 'droppedFrames']
                        .every(key => Number.isSafeInteger(stats[key]) && stats[key] >= 0)) {
                        if (!child.pcmStats && this.child === child) {
                            clearTimeout(this.readyTimer);
                            this.readyTimer = null;
                            this.opened = true;
                            this.failures = 0;
                            this.onState('ALSA device opened in ' + Math.max(0, this.now() - startedAt) + ' ms');
                        }
                        child.pcmStats = stats;
                    }
                } catch (_) { /* helper diagnostics only */ }
            }
        });
        child.stderr.on('data', data => {
            if (this.child !== child) return;
            const message = String(data).trim().slice(0, 240);
            if (message) child.pcmError = message;
        });
        child.once('close', code => {
            if (this.closing === child) {
                this.collect(child);
                clearTimeout(this.closeTimer);
                this.closing = this.closeTimer = null;
            }
            if (this.child === child && IDLE_EXIT.test(child.pcmError || '')) {
                // It ended for want of PCM: the route stays, the next block starts a new one.
                this.restarts++;
                this.closeChild(true);
            } else if (this.child === child) this.fail(child, child.pcmError || 'ALSA process ended (' + code + ')', true);
            if (this.router) this.service();
        });
        return child;
    }
    fail(child, message, closed) {
        if (this.child !== child) return;
        this.failLater(message);
        if (this.mode === 'auto') {
            this.device = '';
            this.releaseAfterJob = true;
        }
        this.closeChild(closed);
        if (this.mode === 'auto' && !this.routeJob) this.runJob(() => {});

    }
    write(block) {
        if (!block || !this.active) return false;
        this.received += block.left ? block.left.length : 0;
        this.inputRate = block.rate;
        if (this.usingPhone()) return this.writePhone(block);
        if (!this.acceptsPcm()) return false;
        try {
            const now = this.now(), child = this.child || this.start();
            if ((this.waitForOpen || child.awaitStats) && !child.pcmStats) return false;
            const pending = child.stdin.writableLength === undefined ? child.stdin._writableState.length : child.stdin.writableLength;
            if (pending > BACKLOG_BYTES) {
                // The service does not read: this block goes, the stream stays (the helper bridges the gap).
                this.dropped++;
                this.converter.reset();
                return false;
            }
            // After a gap the resampler starts afresh; the helper has played silence meanwhile.
            if (this.lastWrite && (now - this.lastWrite > GAP_MS || now < this.lastWrite)) this.converter.reset();
            const pcm = this.converter.convert(block, this.volume);
            if (pcm.length > MAX_PENDING) { this.dropped++; this.converter.reset(); return; }
            if (pcm.length) {
                child.stdin.write(pcm);
                this.lastWrite = now;
                this.queued += pcm.length / 4;
                this.blocks++;
                return true;
            }
        } catch (e) {
            if (this.child) this.fail(this.child, e.message);
            else {
                this.failLater(e.message);
                if (this.mode === 'auto') {
                    this.device = '';
                    this.releaseAfterJob = true;
                    if (!this.routeJob) this.runJob(() => {});
                }
            }
        }
    }
    writePhone(block) {
        if (this.child) this.closeChild();
        try {
            const pcm = this.phoneConverter.convert(block, this.volume);
            const all = this.phoneCarry.length ? Buffer.concat([this.phoneCarry, pcm]) : pcm;
            const whole = all.length - all.length % 8;
            this.phoneCarry = Buffer.from(all.slice(whole));
            if (!whole) return true;
            if (whole > MAX_PENDING) { this.phoneDrops++; this.phoneConverter.reset(); return false; }
            if (!this.phone.send(halfRate(all.slice(0, whole)))) { this.phoneDrops++; return false; }
            this.phoneSent += whole / 8;
            this.phoneAt = this.now();
            this.blocks++;
            return true;
        } catch (e) {
            this.phoneConverter.reset();
            this.failLater(e.message);
            return false;
        }
    }
    collect(child) {
        const stats = child.pcmStats;
        if (!stats) return;
        this.underruns += stats.underruns;
        this.deviceDrops += stats.droppedFrames;
        this.written += stats.writtenFrames || 0;
    }
    closeChild(closed) {
        clearTimeout(this.readyTimer);
        this.readyTimer = null;
        if (this.child) {
            const child = this.child;
            this.child = null;
            if (closed) this.collect(child);
            else {
                this.closing = child;
                child.stdin.destroy();
                child.kill('SIGTERM');
                this.closeTimer = setTimeout(() => {
                    if (this.closing === child) child.kill('SIGKILL');
                }, STOP_MS);
                this.closeTimer.unref();
            }
        }
        this.converter.reset();
        this.lastWrite = 0;
    }
    stop() {
        this.active = false;
        this.holdUntil = 0;
        this.phoneConverter.reset();
        this.phoneCarry = Buffer.alloc(0);
        this.generation++;
        if (this.routeJob) this.releaseAfterJob = true;
        this.device = '';
        this.closeChild();
        if (this.router && !this.routeJob && this.router.owner) this.runJob(() => this.router.release());
        return this.routeJob || Promise.resolve();
    }
    diagnostics() {
        const stream = this.child && this.child.stdin, stats = this.child && this.child.pcmStats;
        const phone = this.usingPhone();
        return {backend: (phone ? 'Phone / ' : 'Native ALSA / ') + this.mode,
            state: phone ? (this.active && this.now() - this.phoneAt < 1000 ? 'PCM' : 'idle') : stats ? 'PCM' : this.child ? 'Opening' :
            this.enabled && this.mode !== 'off' ? 'idle' : 'off',
            device: this.device, rate: RATE, format: 'S16_LE stereo', targetMs: BUFFER_MS,
            pending: stream ? (stream.writableLength === undefined ? stream._writableState.length : stream.writableLength) : 0,
            deviceMs: stats ? stats.pendingFrames / (RATE / 1000) : null,
            bufferMs: stats ? stats.bufferFrames / (RATE / 1000) : null,
            periodMs: stats ? stats.periodFrames / (RATE / 1000) : null,
            underruns: this.underruns + (stats ? stats.underruns : 0),
            // Helper 0.4.0: its queue in front of the device, silence played through gaps, rate correction.
            queueMs: stats && Number.isFinite(stats.queuedFrames) ? stats.queuedFrames / (RATE / 1000) : null,
            latencyTargetMs: stats && Number.isFinite(stats.targetFrames) ? stats.targetFrames / (RATE / 1000) : null,
            silenceMs: stats && Number.isFinite(stats.silenceFrames) ? stats.silenceFrames / (RATE / 1000) : null,
            starved: stats && Number.isFinite(stats.starved) ? stats.starved : null,
            ratePpm: stats && Number.isFinite(stats.ratePpm) ? stats.ratePpm : null,
            helperState: stats && typeof stats.state === 'string' ? stats.state.slice(0, 12) : '',
            held: this.holding(), restarts: this.restarts,
            droppedFrames: this.deviceDrops + (stats ? stats.droppedFrames : 0),
            overflows: this.dropped, route: this.routeInfo(), error: this.error,
            opened: this.opened, received: this.received, queued: this.queued, blocks: this.blocks, inputRate: this.inputRate,
            written: this.written + (stats && stats.writtenFrames || 0),
            phone: {listening: !!(this.phone && this.phone.listening()), sent: this.phoneSent, drops: this.phoneDrops, rate: PHONE_RATE}};
    }
}

module.exports = {AudioOutput, PcmConverter, readDevice, readFrontSource, halfRate, HELPER, PHONE_RATE, HOLD_MS, GAP_MS, BACKLOG_BYTES};
