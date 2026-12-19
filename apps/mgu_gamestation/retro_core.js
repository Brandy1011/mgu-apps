'use strict';

const {spawn, spawnSync} = require('child_process');
const fs = require('fs');
const path = require('path');

const HELPER = '/var/opt/mgu-gamestation-retro/current/mgu-gamestation-retro';
const HEADER = 24, MAX_AUDIO = 4096, MAX_SAVE = 512 * 1024, MAX_DIRECT = 2048;
// Cores given a file path instead of a piped image: a disc, a DS/N64 cartridge the helper maps, or (Retro
// Cores 0.7.0) a core that opens the file itself.
const BY_PATH = ['ps1', 'nds', 'n64', 'sgx', 'pcecd', 'a5200', 'a800', 'neogeo', 'neocd', 'megacd'];
// Cores that write their own save files when the game is unloaded: they get time to finish on quit.
const CORE_SAVES = ['nds', 'lynx', 'pokemini', 'neogeo', 'neocd', 'megacd'];
// Extra request bytes after the two pad masks: DS touch screen, N64 analog sticks.
const EXTRA = {nds: 8, n64: 16};
const FULL = 0x7fff;
// Pacing: a frame a whole period late runs without a picture (helper 0.6.1+: bit 31 of the first pad
// word), so the emulation keeps the clock and the sound stays continuous; at most MAX_SKIP in a row.
// Further than CATCH_UP periods behind (a stall, a pause) the clock starts again.
const SKIP_VIDEO = 0x80000000, MAX_SKIP = 3, CATCH_UP = 6;
const INPUT = ['b', 'y', 'select', 'start', 'up', 'down', 'left', 'right', 'a', 'x', 'l', 'r'];

function mask(pad, id) {
    if (!pad) return 0;
    let bits = INPUT.reduce((word, key, i) => word | (pad[key] ? 1 << i : 0), 0);
    if (id === 'ps1') {
        bits = (bits & ~257) | (pad.a ? 1 : 0) | (pad.b ? 256 : 0);
        if (pad.l2) bits |= 1 << 12;
        if (pad.r2) bits |= 1 << 13;
    }
    if (id === 'a26' && pad.a) bits |= 1;
    if (id === 'ngp') bits = (bits & ~257) | (pad.a ? 1 : 0) | (pad.b ? 256 : 0);
    if (id === 'vb') {
        if (pad.rUp) bits |= 1 << 12;
        if (pad.rLeft) bits |= 1 << 13;
        if (pad.rDown) bits |= 1 << 14;
        if (pad.rRight) bits |= 1 << 15;
    }
    if (id === 'sms' || id === 'gg') {
        // BlastEm with a Master System / Game Gear cartridge: buttons 1 and 2 are RetroPad A and R
        // (Mega Drive B and C), Start is the Game Gear's Start. The Master System's Pause is not wired.
        bits = (bits & 0xf8) | (pad.a ? 256 : 0) | (pad.b ? 1 << 11 : 0);
    }
    if (id === 'md') {
        // BlastEm: RetroPad B/A/R are Mega Drive A/B/C.
        bits = (bits & ~0xf01) | (pad.a ? 1 : 0) | (pad.b ? 256 : 0) | (pad.c ? 1 << 11 : 0);
    }
    if (id === 'n64') {
        // ParaLLEl N64 default map: B=A, Y=B, Select=L, L2=Z, R2=R, X/A/L/R = C up/down/left/right.
        // The D-pad keys drive the analog stick (stick()), not the N64 D-pad.
        bits = (pad.a ? 1 : 0) | (pad.b ? 2 : 0) | (pad.start ? 8 : 0) | (pad.l ? 4 : 0) |
            (pad.l2 ? 1 << 12 : 0) | (pad.r ? 1 << 13 : 0) | (pad.rUp ? 1 << 9 : 0) |
            (pad.rDown ? 1 << 8 : 0) | (pad.rLeft ? 1 << 10 : 0) | (pad.rRight ? 1 << 11 : 0);
    }
    if (id === 'a5200' || id === 'a800') {
        // Atari800: the joystick trigger is RetroPad B (A is the 5200's second button), as on the 2600 card.
        bits = (bits & ~257) | (pad.a ? 1 : 0) | (pad.b ? 256 : 0);
    }
    if (id === 'neogeo' || id === 'neocd') {
        // Geolith: Neo Geo A/B/C/D are RetroPad B/A/Y/X; Select is the coin slot.
        bits = (bits & 0xfc) | (pad.a ? 1 : 0) | (pad.b ? 256 : 0) | (pad.c ? 2 : 0) | (pad.x ? 512 : 0);
    }
    if (id === 'megacd') {
        // ClownMDEmu: Mega Drive A/B/C are RetroPad Y/B/A.
        bits = (bits & 0xf8) | (pad.a ? 2 : 0) | (pad.b ? 1 : 0) | (pad.c ? 256 : 0);
    }
    if (id === 'pokemini') {
        // PokeMini: C is RetroPad R, Shake is L; Select (power off) is never sent.
        bits = (bits & 0x5f1) | (pad.c ? 1 << 11 : 0);
    }
    if (id === 'ws') {
        if (pad.rUp) bits |= 1 << 13;
        if (pad.rDown) bits |= 1 << 12;
        if (pad.rLeft) bits |= 1 << 10;
        if (pad.rRight) bits |= 1 << 11;
    }
    return bits;
}

/** N64 sticks for one pad: [lx, ly, rx, ry] in libretro units. A controller's own analog axes
 * (pad.axes, -1..1) win; otherwise the D-pad keys tilt the control stick fully. */
function stick(pad) {
    const out = [0, 0, 0, 0];
    if (!pad) return out;
    const axes = Array.isArray(pad.axes) ? pad.axes : null;
    const unit = v => Math.max(-FULL, Math.min(FULL, Math.round(v * FULL)));
    if (axes && (Math.abs(axes[0]) > 0.15 || Math.abs(axes[1]) > 0.15)) {
        out[0] = unit(axes[0]); out[1] = unit(axes[1]);
    } else {
        // Diagonals keep the N64 stick inside its octagon (about 70 % on each axis).
        const x = (pad.right ? 1 : 0) - (pad.left ? 1 : 0), y = (pad.down ? 1 : 0) - (pad.up ? 1 : 0);
        const k = x && y ? 0.7 : 1;
        out[0] = unit(x * k); out[1] = unit(y * k);
    }
    return out;
}

// What the helper understands, asked once per installed file (path, size, change time): `--capabilities`
// prints words such as "skip-video md-sms-gg" (0.6.1 and later). Older helpers exit without output.
const capabilityCache = new Map();
function helperCapabilities(helper) {
    let key;
    try {
        const st = fs.statSync(helper);
        key = helper + '\0' + st.size + '\0' + st.mtime.getTime();
    } catch (_) { return []; }
    if (capabilityCache.has(key)) return capabilityCache.get(key);
    let words = [];
    try {
        const out = spawnSync(helper, ['--capabilities'], {encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore']});
        if (out.status === 0 && typeof out.stdout === 'string') words = out.stdout.trim().split(/\s+/).filter(Boolean);
    } catch (_) { /* not runnable: no capabilities */ }
    capabilityCache.set(key, words);
    return words;
}

/** Whether `helper` runs frames without a picture (bit 31 of the first pad word). */
function helperCanSkip(helper) { return helperCapabilities(helper).includes('skip-video'); }

// One isolated libretro process per game. At most one frame request is in flight.
class RetroGame {
    constructor(id, bytes, paint, opts) {
        // opts.coreFile: the core the helper loads for this console (absent from an older Retro Cores tool).
        if (opts.coreFile && !fs.existsSync(path.join(path.dirname(opts.helper || HELPER), opts.coreFile)))
            throw new Error(opts.coreMissing || 'missing core ' + opts.coreFile);
        this.asynchronous = true;
        this.paint = paint;
        this.opts = opts;
        this.id = id;
        // The pad layout: the core's own, or the console's when one core runs several (BlastEm: sms, gg).
        this.pad = opts.pad || id;
        this.header = Buffer.allocUnsafe(HEADER);
        this.offset = 0;
        this.body = this.packet = null;
        this.buffers = [null, null];
        this.bufferIndex = 0;
        this.left = new Float32Array(MAX_AUDIO);
        this.right = new Float32Array(MAX_AUDIO);
        this.save = opts.save || null;
        this.started = this.stopped = false;
        this.nextDue = this.sentAt = 0;
        this.inputEpoch = this.sentEpoch = 0;
        this.timer = this.deadline = null;
        this.immediate = false;
        this.canSkip = opts.canSkip !== undefined ? !!opts.canSkip : helperCanSkip(opts.helper || HELPER);
        this.skipped = this.skipRun = this.resyncs = 0;
        this.error = '';
        const disc = BY_PATH.includes(id);
        // Direct video: the helper writes frames to this /dev/shm file and the renderer reads it
        // itself (no pixels through Node). Without it the helper sends RGBA as before.
        this.videoFile = opts.videoFile || null;
        this.video = null;
        const args = [id, disc ? bytes : opts.name].concat(this.videoFile ? [this.videoFile] : []);
        const env = Object.assign({}, process.env, opts.env || {});
        const child = this.child = spawn(opts.helper || HELPER, args, {stdio: ['pipe', 'pipe', 'pipe'], env});
        child.on('error', err => this.fail(err.message));
        child.stdin.on('error', err => {
            if (err.code !== 'EPIPE') this.fail(err.message);
        });
        child.stderr.on('data', part => { this.error = (this.error + part).slice(-500); });
        child.stdout.on('data', part => {
            if (this.stopped) return;
            try { this.receive(part); }
            catch (err) { this.fail(err.message); }
        });
        child.once('close', (code, signal) => {
            if (!this.stopped) this.fail(this.error.trim() || 'Native emulator ended (' + (signal || code) + ')');
        });
        const init = Buffer.alloc(8);
        init.writeUInt32LE(disc ? 0 : bytes.length, 0);
        init.writeUInt32LE(this.save ? this.save.length : 0, 4);
        child.stdin.write(init);
        if (!disc) child.stdin.write(bytes);
        if (this.save) child.stdin.write(this.save);
        this.deadline = setTimeout(() => this.fail('Native emulator did not start'), 5000);
    }
    receive(chunk) {
        for (let i = 0; i < chunk.length;) {
            const target = this.body || this.header;
            const n = Math.min(chunk.length - i, target.length - this.offset);
            chunk.copy(target, this.offset, i, i + n);
            i += n;
            this.offset += n;
            if (this.offset < target.length) continue;
            this.offset = 0;
            if (this.body) {
                const packet = this.packet, bytes = this.body;
                this.packet = this.body = null;
                this.deliver(packet, bytes);
                continue;
            }
            const [type, width, height, samples, save, reserved] = Array.from({length: 6}, (_, j) => this.header.readUInt32LE(j * 4));
            if (reserved) throw new Error('Invalid native emulator packet');
            if (type === 1 && !this.frameMs && width >= 10000 && width <= 100000 &&
                height >= 8000 && height <= 192000 && !samples && !save) {
                clearTimeout(this.deadline);
                this.deadline = null;
                this.frameMs = 1000000 / width;
                this.rate = height;
                this.schedule();
                continue;
            }
            const direct = type === 3 && !!this.videoFile;
            if ((type !== 2 && !direct) || !this.sentAt || width > (direct ? MAX_DIRECT : 768) || height > (direct ? MAX_DIRECT : 512) ||
                (!!width !== !!height) || samples > MAX_AUDIO || save > MAX_SAVE)
                throw new Error('Invalid native emulator frame');
            const pixels = direct ? 0 : width * height * 4, size = pixels + samples * 4 + save;
            this.packet = {width, height, pixels, samples, save, direct};
            if (size) {
                // Preserve the last complete frame while the next packet arrives in chunks.
                const slot = this.packet.slot = this.bufferIndex ^ 1;
                let buffer = this.buffers[slot];
                if (!buffer || buffer.length < size) buffer = this.buffers[slot] = Buffer.allocUnsafe(size);
                this.body = buffer.subarray(0, size);
            } else this.deliver(this.packet, null);
        }
    }
    deliver(frame, bytes) {
        clearTimeout(this.deadline);
        const spent = Date.now() - this.sentAt;
        this.deadline = null;
        this.sentAt = 0;
        if (frame.save) this.save = Buffer.from(bytes.slice(bytes.length - frame.save));
        if (!this.opts.canRun() || this.sentEpoch !== this.inputEpoch) {
            this.nextDue = 0;
            this.schedule();
            return;
        }
        if (frame.direct && frame.width) {
            const changed = !this.video || this.video.width !== frame.width || this.video.height !== frame.height;
            this.video = {width: frame.width, height: frame.height};
            if (this.opts.onVideo) this.opts.onVideo(this.videoFile, frame.width, frame.height, changed);
        } else if (frame.pixels) {
            this.bufferIndex = frame.slot;
            this.paint(bytes.slice(0, frame.pixels), frame.width, frame.height);
        }
        let audio = null;
        if (frame.samples && (!this.opts.canAudio || this.opts.canAudio())) {
            for (let i = 0; i < frame.samples; i++) {
                this.left[i] = bytes.readInt16LE(frame.pixels + i * 4) / 32768;
                this.right[i] = bytes.readInt16LE(frame.pixels + i * 4 + 2) / 32768;
            }
            audio = {rate: this.rate, left: this.left.subarray(0, frame.samples), right: this.right.subarray(0, frame.samples)};
        }
        this.opts.onFrame(audio, Math.max(0, spent));
        this.schedule();
    }
    tick() {
        this.started = true;
        this.schedule();
    }
    schedule() {
        if (!this.started || this.stopped || !this.frameMs || this.sentAt || this.timer || !this.opts.canRun()) return;
        const wait = this.nextDue - Date.now(), send = () => {
            this.timer = null;
            if (!this.stopped && this.opts.canRun()) this.send();
        };
        // Behind the clock the next frame goes at once (setTimeout(0) would wait a millisecond).
        this.immediate = !this.nextDue || wait <= 0;
        this.timer = this.immediate ? setImmediate(send) : setTimeout(send, wait);
    }
    send() {
        const now = Date.now(), pads = this.opts.pads(), input = Buffer.alloc(8 + (EXTRA[this.id] || 0));
        const late = this.nextDue ? now - this.nextDue : 0;
        if (!this.nextDue || late > CATCH_UP * this.frameMs) {
            if (this.nextDue) this.resyncs++;
            this.nextDue = now;
        }
        const skip = this.canSkip && now - this.nextDue >= this.frameMs && this.skipRun < MAX_SKIP;
        this.skipRun = skip ? this.skipRun + 1 : 0;
        if (skip) this.skipped++;
        this.nextDue += this.frameMs;
        this.sentEpoch = this.inputEpoch;
        input.writeUInt32LE((mask(pads[0], this.pad) | (skip ? SKIP_VIDEO : 0)) >>> 0, 0);
        input.writeUInt32LE(mask(pads[1], this.pad), 4);
        if (this.id === 'nds') {
            // The touch screen as libretro pointer coordinates over the whole picture.
            const p = this.opts.pointer && this.opts.pointer();
            const at = v => Math.max(-0x7fff, Math.min(0x7fff, Math.round(v * 0xffff - 0x8000)));
            input.writeInt16LE(p ? at(p.x) : 0, 8);
            input.writeInt16LE(p ? at(p.y) : 0, 10);
            input.writeUInt32LE(p && p.down ? 1 : 0, 12);
        }
        if (this.id === 'n64') [0, 1].forEach(i => stick(pads[i]).forEach((v, j) => input.writeInt16LE(v, 8 + i * 8 + j * 2)));
        this.sentAt = now;
        this.deadline = setTimeout(() => this.fail('Native emulator frame timed out'), 750);
        this.child.stdin.write(input);
    }
    /** Frames run without a picture to keep up, and restarts of the clock after falling too far behind. */
    pacing() { return {skipped: this.skipped, resyncs: this.resyncs, canSkip: this.canSkip}; }
    releaseInput() {
        this.inputEpoch++;
        if (this.timer) {
            if (this.immediate) clearImmediate(this.timer);
            else clearTimeout(this.timer);
        }
        this.timer = null;
        this.nextDue = 0;
        this.skipRun = 0;
    }
    sram() { return this.save; }
    fail(message) {
        if (this.stopped) return;
        this.stop();
        this.opts.onError(message);
    }
    stop() {
        if (this.stopped) return;
        this.stopped = true;
        this.releaseInput();
        clearTimeout(this.deadline);
        const child = this.child, file = this.videoFile;
        const cleanup = () => {
            if (!file) return;
            try { require('fs').unlinkSync(file); } catch (_) { /* the helper removed it */ }
        };
        if (CORE_SAVES.includes(this.id) && child.exitCode === null && !child.killed) {
            // The core writes its save files while unloading: end input, then allow it a moment.
            const timer = setTimeout(() => { child.kill('SIGKILL'); cleanup(); }, 2000);
            child.once('close', () => { clearTimeout(timer); cleanup(); });
            child.stdin.end();
            return;
        }
        child.stdin.destroy();
        child.kill('SIGKILL');
        cleanup();
    }
}

module.exports = {RetroGame, HELPER, mask, stick, BY_PATH, CORE_SAVES, helperCapabilities, helperCanSkip, SKIP_VIDEO, MAX_SKIP, CATCH_UP};
