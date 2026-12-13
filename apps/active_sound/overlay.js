'use strict';
/*
 * overlay.js - Active Sound on the head unit through BMW's own app audio channel "OapGenericOverlay".
 *
 * Found on the G21 (MGU, 29.11.2026): the OAP sources OAPGenericMedia / -Interrupt / -Overlay are
 * available, and /etc/mediaconfig/mediaapp_config_hu.xml maps OapGenericOverlay to MediaEngine4 with
 * connection format CF_TS_MEDIA_OVERLAY - a channel meant to sound on top of the current media
 * (CarPlay keeps playing). Its only input is BMW's MediaPlayer (playFile, no raw PCM), so this module
 * serves the live engine sound as an endless WAV stream on loopback and asks the player to play that
 * URL (or, as a fallback, a named pipe). Whether the media engine accepts a stream, and with how much
 * delay, is what the car has to show; every step is reported.
 *
 * Safety as in Equalizer's bmw_music.js: OAPGenericOverlay must exist once and not be in use; only the
 * connection AudioManager confirmed for this process is disconnected (after STOP); nothing else is
 * touched. The stream is paced by the clock (short lead), so the player cannot run far ahead.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const COMMAND = 'org.genivi.am.commandinterface.CommandControl';
const PLAYER = 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer';
const INSTANCE = 'OapGenericOverlay';
const SOURCE = 'OAPGenericOverlay';
const SINK = 'MediaSink_Front';
const PORT = 18886;
const RATE = 48000;
const LEAD_MS = 80;
const TICK_MS = 10;
const T = 2200;
const SIZED = 10 * 60 * RATE * 4;     // 'url-sized': 10 minutes announced
const OBSERVE_MS = 2500;             // how long an attempt must run without a player error
const CLIP_END_MS = 5800;            // test clips are 6 s long; currentItemTime.elapsed is in ms

const ok = (r) => r && (r.amError === 'E_OK' || r.amError === 0);
const playerOk = (r) => r && (r.EntError === 'OK' || r.EntError === 0 || r.EntError === undefined && !r.error);
const id = (n) => Number.isInteger(n) && n > 0 && n <= 65535;
const linkId = (c) => (c.mainConnectionID === undefined ? c.connectionID : c.mainConnectionID);
const live = (c) => c.connectionState !== 'CS_DISCONNECTED' && c.connectionState !== 4;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** WAV header for an endless stream (sizes at their maximum, as live streams do). */
function streamHeader(rate, dataBytes) {
    const h = Buffer.alloc(44), data = dataBytes || 0xFFFFFFFF - 36;
    h.write('RIFF', 0, 'ascii'); h.writeUInt32LE(data + 36, 4); h.write('WAVE', 8, 'ascii');
    h.write('fmt ', 12, 'ascii'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
    h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34);
    h.write('data', 36, 'ascii'); h.writeUInt32LE(data, 40);
    return h;
}

class OverlayOutput {
    /**
     * signals: ctx.signals; render(n) -> Buffer of n S16LE stereo frames at 48 kHz;
     * opts: { log, onState, port, wait, tmp, modes, execFile, testWav(rate) -> Promise<Buffer>, clips: { mp3, m4a } (base64),
     *         report(obj) }
     */
    constructor(signals, render, opts) {
        const o = opts || {};
        this.signals = signals; this.render = render;
        this.log = o.log || console; this.onState = o.onState || (() => {});
        this.port = o.port === undefined ? PORT : o.port;
        this.wait = o.wait || delay; this.tmp = o.tmp || '/tmp';
        // Car tests 0.5.1/0.5.2 (G21): http never fetched, pipe ITEM_UNPLAYABLE, a readable 48 kHz WAV in /tmp
        // accepted but silent (clock at 0). 0.5.3 tries finished files in other formats and presses PLAY.
        // A mode only counts when the player demonstrably reads or its clock runs.
        // 0.5.3 (G21): the first playFile after our own connect -> ITEM_UNPLAYABLE, every later one stopped,
        // PLAY ignored, for WAV/MP3/AAC alike. 0.5.4 starts without our connect.
        // 0.5.4 (G21): without any link MP3 'played' with no sound - the clock was at the clip end after 0.5 s,
        // the overlay source stayed unconnected. 0.5.5 connects right after playFile ('+late').
        this.modes = o.modes || ['mp3+late', 'wav44+late', 'm4a+late'];
        this.clips = o.clips || null; this.wavCache = {};
        this.dataDir = o.dataDir || null;
        // BMW app channel: OapGenericOverlay/OAPGenericOverlay (default) or OapGenericInterrupt/OAPGenericInterrupt
        this.instance = o.instance || INSTANCE; this.source = o.source || SOURCE;
        this.testWav = o.testWav || null; this.report = o.report || (() => {});
        this.execFile = o.execFile || cp.execFile;
        this.token = crypto.randomBytes(8).toString('hex');
        this.am = null; this.player = null; this.run = null; this.uncertain = false;
        this.status = 'off'; this.detail = '';
        this.stats = { clients: 0, served: 0, firstByteMs: null, playerTime: null };
    }
    get stopping() { return this._stopping || null; }
    state(status, detail) { this.status = status; this.detail = detail || ''; this.onState({ status, detail: this.detail }); }
    playing() { return !!this.run; }
    url() { return 'http://127.0.0.1:' + this.run.port + '/engine-' + this.token + '.wav'; }
    call(p, m, a) { return this.signals.call(p, m, a || {}, T); }
    async proxies() {
        if (!this.am) this.am = await this.signals.proxy(COMMAND, '1');
        if (!this.player) {
            const p = await this.signals.proxy(PLAYER, this.instance);
            try { await this.signals.on(p, 'playbackErrorEvent', (e) => { if (this.run) this.run.playerError = e || true; }); } catch (_) { /* optional */ }
            try {
                await this.signals.on(p, 'playerState', (v) => {
                    const a = this.run && this.run.attempt;
                    if (a && a.states.length < 12) a.states.push(String(v && typeof v === 'object' ? JSON.stringify(v) : v));
                });
            } catch (_) { /* optional */ }
            this.player = p;
        }
    }
    async list(method, key) {
        const r = await this.call(this.am, method);
        const k = ok(r) && [key, 'listConnections', 'listMainConnections'].find((x) => Array.isArray(r[x]));
        if (!k) throw new Error('AudioManager：' + method + ' 不可用');
        return r[k];
    }
    /** Start: stream server, connect, playFile. Resolves when the player was asked to play. */
    start() {
        if (this.run) return Promise.resolve(true);
        if (this._stopping) return Promise.resolve(false);      // the previous run still releases its link
        if (this.uncertain) { this.state('error', '叠加通道连接此前未确认；请重启应用'); return Promise.resolve(false); }
        const run = { t0: 0, produced: 0, res: null, server: null, timer: null, owner: null, startedAt: Date.now(), playerError: null };
        this.run = run;
        this.stats = { clients: 0, served: 0, firstByteMs: null, playerTime: null };
        return this.begin(run).then(() => true, (e) => { this.fail(run, String(e.message || e)); return false; });
    }
    async begin(run) {
        this.state('connecting', '正在启动叠加流');
        await this.proxies();
        const src = await this.list('getListMainSources', 'listMainSources');
        const snk = await this.list('getListMainSinks', 'listMainSinks');
        const s = src.filter((x) => x.name === this.source), k = snk.filter((x) => x.name === SINK);
        if (s.length !== 1 || !id(s[0].sourceID)) throw new Error(this.source + ' 未找到');
        if (k.length !== 1 || !id(k[0].sinkID)) throw new Error(SINK + ' 未找到');
        const before = await this.list('getListMainConnections', 'listMainConnections');
        if (before.some((c) => c.sourceID === s[0].sourceID && live(c))) throw new Error(this.source + ' 已被其他应用占用');
        run.ids = { source: s[0].sourceID, sink: k[0].sinkID };
        if (this.run !== run) return;
        // Try the inputs one after the other and keep the first one the player plays for OBSERVE_MS without
        // a playbackErrorEvent. Every attempt is recorded (requests the player made, bytes read, error).
        // A mode ending in '+link' connects OAPGenericOverlay to the front speakers ourselves first; without it
        // the BMW media app is left to route the source (car tests 0.5.1-0.5.3 always connected first and the
        // very first playFile then failed with ITEM_UNPLAYABLE, every later one stayed stopped).
        const rep = { at: new Date().toISOString(), connection: null, attempts: [] };
        try { const c = await this.player.getValue('playerCapabilities', 1500); rep.capabilities = JSON.stringify(c).slice(0, 400); } catch (e) { rep.capabilities = 'n/a: ' + (e.message || e); }
        await this.attempts(run, rep);
    }
    /** Links of the overlay source / front sink, for the report. */
    async links(run) {
        try {
            const l = await this.list('getListMainConnections', 'listMainConnections');
            return l.filter((c) => c.sourceID === run.ids.source || c.sinkID === run.ids.sink)
                .map((c) => linkId(c) + ':' + c.sourceID + '>' + c.sinkID + ':' + c.connectionState).join(' ');
        } catch (e) { return 'n/a'; }
    }
    async link(run) {
        const before = await this.list('getListMainConnections', 'listMainConnections');
        const own = before.find((c) => c.sourceID === run.ids.source && c.sinkID === run.ids.sink && live(c));
        if (own) { run.foreign = linkId(own); return; }       // the media app routed it already: never ours to remove
        this.state('connecting', '正在将 ' + this.source + ' 连接到前扬声器');
        let reply;
        try { reply = await this.call(this.am, 'connect', { sourceID: run.ids.source, sinkID: run.ids.sink }); }
        catch (_) { this.uncertain = true; throw new Error('叠加通道连接未确认'); }
        if (!ok(reply) || !id(reply.mainConnectionID) || before.some((c) => linkId(c) === reply.mainConnectionID))
            throw new Error('AudioManager 拒绝了叠加通道连接' + (reply && reply.amError ? ' (' + reply.amError + ')' : ''));
        run.owner = { id: reply.mainConnectionID, source: run.ids.source, sink: run.ids.sink };
    }
    async attempts(run, rep) {
        const isFile = (m) => !/^(fifo|url)/.test(m);
        for (const full of this.modes) {
            if (this.run !== run) return;
            const mode = full.replace(/\+(link|late)$/, '');
            const at = { mode: full, requests: [], bytes: 0, states: [] }, served0 = this.stats.served;
            rep.attempts.push(at); run.attempt = at; run.playerError = null;
            if (/\+link$/.test(full) && !run.owner && !run.foreign) {
                await this.link(run);
                rep.connection = run.owner ? run.owner.id : 'media app ' + run.foreign;
                if (this.run !== run) return;
            }
            this.state('connecting', '正在尝试输入 ' + full);
            let target;
            try {
                if (mode === 'fifo') target = await this.openFifo(run);
                else if (mode === 'url' || mode === 'url-sized') target = await this.listen(run, mode === 'url-sized' ? SIZED : 0);
                else {
                    const clip = await this.testClip(mode);
                    if (!clip) { at.result = 'skipped (no clip)'; continue; }
                    target = await this.writeTestFile(run, clip.name, clip.data);
                }
            } catch (e) { at.result = 'input failed: ' + e.message; continue; }
            at.target = target;
            run.fileStarted = true;
            let played;
            try { played = await this.call(this.player, 'playFile', { path: target, languageCode: 0 }); } catch (e) { played = { error: e.message }; }
            at.playFile = JSON.stringify(played).slice(0, 160);
            at.linksBefore = await this.links(run);
            if (!playerOk(played)) { at.result = 'refused'; this.closeInput(run); continue; }
            // '+late': connect the overlay source only once the player has its item (0.5.4: without any link the
            // clip 'ran' to its end at once - clock 6060 ms after 0.5 s - with no route to a speaker)
            if (/\+late$/.test(full) && !run.owner && !run.foreign) {
                try { await this.link(run); } catch (e) { at.linkError = e.message; }
                rep.connection = run.owner ? run.owner.id : run.foreign ? 'media app ' + run.foreign : null;
                if (this.run !== run) return;
            }
            // proof of playback: bytes read from our stream/pipe, or the player's clock moving.
            // After 1 s without proof press PLAY once: the overlay player may load the item stopped.
            // A file only counts when its clock advances between two samples and is not already at the end
            // (an item without a route runs through at once).
            let proof = false, last = null;
            at.times = [];
            for (let t = 0; t < OBSERVE_MS && this.run === run && !run.playerError && !proof; t += 500) {
                await this.wait(500);
                at.bytes = (this.stats.served - served0) * 4;
                at.playerTime = await this.playerTime();
                at.times.push(at.playerTime);
                const moving = at.playerTime !== null && last !== null && at.playerTime > last && at.playerTime < CLIP_END_MS;
                last = at.playerTime;
                proof = (!isFile(mode) && run.res && at.bytes > 0) || (isFile(mode) ? moving : at.playerTime !== null && at.playerTime > 0);
                if (!proof && !run.playerError && t === 500 && !at.kicked) {
                    at.kicked = true;
                    for (const action of ['PRESS', 'RELEASE']) {
                        try { at.play = JSON.stringify(await this.call(this.player, 'sendButtonEvent', { button: 'PLAY', action })).slice(0, 80); } catch (e) { at.play = 'error ' + e.message; }
                    }
                }
            }
            try { at.playerState = JSON.stringify(await this.player.getValue('playerState', 1500)).slice(0, 120); } catch (e) { at.playerState = 'n/a: ' + (e.message || e); }
            at.linksAfter = await this.links(run);
            if (run.playerError || !proof) {
                at.result = run.playerError ? 'playback error'
                    : at.times.length && at.times[0] >= CLIP_END_MS ? 'ran through at once (no audio route)'
                    : 'silent (player did not read, clock stood still)';
                if (run.playerError) at.error = typeof run.playerError === 'object' ? JSON.stringify(run.playerError).slice(0, 300) : String(run.playerError);
                await this.stopPlayer();
                this.closeInput(run);
                await this.wait(300);
                continue;
            }
            at.result = 'playing';
            run.mode = mode; run.clip = isFile(mode);
            this.report(rep);
            this.log.info('[Active Sound] overlay attempts: ' + JSON.stringify(rep));
            this.state('playing', isFile(mode)
                ? '叠加测试片段播放中（6 秒，' + mode + '）- 见报告'
                : '叠加通道：BMW 播放器正在播放实时流（' + mode + '）');
            this.watch(run);            // runs until stop(); start() resolves now
            return;
        }
        this.report(rep);
        this.log.info('[Active Sound] overlay attempts: ' + JSON.stringify(rep));
        throw new Error('BMW 播放器未播放任何输入（' + rep.attempts.map((a) => a.mode + ': ' + a.result).join(', ') + '）');
    }
    /** Test clip for a file mode: { name, data } or null. wav48/wav44 are rendered, mp3/m4a are shipped. */
    async testClip(mode) {
        if (mode === 'wav48' || mode === 'wav44' || mode === 'file') {
            if (!this.testWav) return null;
            const rate = mode === 'wav44' ? 44100 : 48000;
            if (!this.wavCache[rate]) this.wavCache[rate] = await this.testWav(rate);
            return { name: 'engine-test-' + rate + '.wav', data: this.wavCache[rate] };
        }
        let clips = this.clips;
        if (!clips) { try { clips = this.clips = require('./overlay_clips'); } catch (_) { return null; } }
        if (!clips[mode]) return null;
        return { name: 'engine-test.' + mode, data: Buffer.from(clips[mode], 'base64') };
    }
    async playerTime() {
        try { const tm = await this.player.getValue('currentItemTime', 1500); return tm && Number.isFinite(tm.elapsed) ? tm.elapsed : null; }
        catch (_) { return null; }
    }
    async stopPlayer() {
        for (const action of ['PRESS', 'RELEASE']) {
            try { await this.call(this.player, 'sendButtonEvent', { button: 'STOP', action }); } catch (_) { /* best effort */ }
        }
    }
    /** Finite test file in a world-readable temp folder (the media engine runs as another user). */
    async writeTestFile(run, name, data) {
        const dir = fs.mkdtempSync(path.join(this.tmp, 'active-sound-'));
        fs.chmodSync(dir, 0o755);
        const file = path.join(dir, name);
        fs.writeFileSync(file, data); fs.chmodSync(file, 0o644);
        run.dir = dir; run.file = file;
        return file;
    }
    /** Loopback HTTP server: one endless WAV, paced by the clock. */
    listen(run, sized) {
        return new Promise((resolve, reject) => {
            const server = http.createServer((req, res) => {
                const a = String(req.socket.remoteAddress || '');
                if (run.attempt && run.attempt.requests.length < 12)
                    run.attempt.requests.push([req.method, req.url.replace(this.token, '<t>'), req.headers.range || '', String(req.headers['user-agent'] || '').slice(0, 60)].join(' '));
                if (!/^(::ffff:)?127\.0\.0\.1$|^::1$/.test(a) || req.url.indexOf('/engine-' + this.token + '.wav') !== 0) {
                    res.writeHead(404); return res.end();
                }
                if (this.run !== run) { res.writeHead(503); return res.end(); }
                const head = { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store', 'Connection': 'close', 'Accept-Ranges': 'none' };
                if (sized) head['Content-Length'] = String(44 + sized);
                if (req.method === 'HEAD') { res.writeHead(200, head); return res.end(); }
                this.stats.clients++;
                if (run.res) { try { run.res.end(); } catch (_) { /* replaced */ } }   // the player reconnected
                res.writeHead(200, head);
                res.write(streamHeader(RATE, sized));
                run.res = res; run.t0 = Date.now(); run.produced = 0;
                if (this.stats.firstByteMs === null) this.stats.firstByteMs = Date.now() - run.startedAt;
                res.on('close', () => { if (run.res === res) run.res = null; });
            });
            server.on('error', reject);
            server.listen(run.server === undefined || run.server === null ? this.port : 0, '127.0.0.1', () => {
                run.server = server; run.port = server.address().port;
                run.timer = setInterval(() => this.pump(run), TICK_MS);
                resolve(this.url());
            });
        });
    }
    /** Fallback: a named pipe in /tmp, written with the same clock pacing once the player opens it. */
    openFifo(run) {
        const dir = fs.mkdtempSync(path.join(this.tmp, 'active-sound-'));
        fs.chmodSync(dir, 0o711);
        const fifo = path.join(dir, 'engine.wav');
        return new Promise((resolve, reject) => {
            this.execFile('mkfifo', ['-m', '0644', fifo], { timeout: 2000 }, (err) => {
                if (err) return reject(new Error('mkfifo 失败：' + err.message));
                run.dir = dir; run.fifo = fifo;
                const gen = run.inputGen = (run.inputGen || 0) + 1;
                // opening for write blocks until the player opens it for reading: do it asynchronously
                fs.open(fifo, 'w', (e, fd) => {
                    run.fifoPending = false;
                    if (e || this.run !== run || run.inputGen !== gen) { if (!e) fs.close(fd, () => {}); return; }
                    const res = fs.createWriteStream(null, { fd });
                    res.on('error', () => { if (run.res === res) run.res = null; });
                    res.write(streamHeader(RATE, SIZED));
                    run.res = res; run.t0 = Date.now(); run.produced = 0; this.stats.clients++;
                    if (this.stats.firstByteMs === null) this.stats.firstByteMs = Date.now() - run.startedAt;
                });
                run.fifoPending = true;
                run.timer = setInterval(() => this.pump(run), TICK_MS);
                resolve(fifo);
            });
        });
    }
    closeInput(run) {
        clearInterval(run.timer); run.timer = null;
        run.inputGen = (run.inputGen || 0) + 1;
        // a writer still waiting for a reader would block a worker thread forever: open the read side once
        if (run.fifoPending && run.fifo) {
            try { fs.closeSync(fs.openSync(run.fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)); } catch (_) { /* gone */ }
        }
        run.fifo = null;
        if (run.res) { try { run.res.end(); } catch (_) { /* gone */ } run.res = null; }
        if (run.server) { try { run.server.close(); } catch (_) { /* closed */ } run.server = null; }
        if (run.dir) {
            try { fs.unlinkSync(path.join(run.dir, 'engine.wav')); } catch (_) { /* gone */ }
            if (run.file) { try { fs.unlinkSync(run.file); } catch (_) { /* gone */ } run.file = null; }
            try { fs.rmdirSync(run.dir); } catch (_) { /* gone */ }
            run.dir = null;
        }
    }
    pump(run) {
        if (this.run !== run || !run.res) return;
        const due = Math.floor((Date.now() - run.t0 + LEAD_MS) / 1000 * RATE);
        let want = due - run.produced;
        if (want > RATE / 4) { run.produced = due - RATE / 50; want = RATE / 50; }
        while (want > 0) {
            const n = Math.min(960, want);
            try { run.res.write(this.render(n)); } catch (_) { run.res = null; return; }
            run.produced += n; want -= n; this.stats.served += n;
        }
    }
    /** Every second: player error, own connection still there, player position. */
    async watch(run) {
        while (this.run === run) {
            await this.wait(1000);
            if (this.run !== run) return;
            try {
                if (run.playerError) throw new Error('BMW 播放器报告播放错误' + (typeof run.playerError === 'object' ? ' ' + JSON.stringify(run.playerError).slice(0, 80) : ''));
                if (run.clip && Date.now() - run.startedAt > 12000) throw new Error('测试片段 ' + run.mode + ' 已播放（见叠加报告）');
                if (run.owner) {
                    const links = await this.list('getListMainConnections', 'listMainConnections');
                    if (!links.some((c) => linkId(c) === run.owner.id && live(c))) throw new Error('叠加通道连接已被车辆断开');
                }
                try {
                    const t = await this.player.getValue('currentItemTime', 1500);
                    this.stats.playerTime = t && Number.isFinite(t.elapsed) ? t.elapsed : null;
                } catch (_) { this.stats.playerTime = null; }
            } catch (e) { return this.fail(run, String(e.message || e)); }
        }
    }
    fail(run, msg) {
        if (this.run !== run) return;
        this.log.warn('[Active Sound] overlay: ' + msg);
        this.stop(['error', msg]);
    }
    stop(final) {
        if (!this.run) return this._stopping || Promise.resolve();
        const p = this._stopping = this.release(final).then(() => { if (this._stopping === p) this._stopping = null; });
        return p;
    }
    async release(final) {
        const run = this.run;
        if (!run) return;
        this.run = null;
        this.closeInput(run);
        try {
            if (run.fileStarted) await this.stopPlayer();
            if (run.owner) {
                const links = await this.list('getListMainConnections', 'listMainConnections');
                if (links.some((c) => linkId(c) === run.owner.id && live(c))) {
                    const r = await this.call(this.am, 'disconnect', { mainConnectionID: run.owner.id });
                    if (!ok(r)) this.log.warn('[Active Sound] overlay: disconnect refused');
                }
            }
        } catch (e) { this.log.warn('[Active Sound] overlay release: ' + (e.message || e)); }
        this.state.apply(this, final || ['off', '']);
    }
}

module.exports = { OverlayOutput, streamHeader, PLAYER, INSTANCE, SOURCE, PORT, RATE };
