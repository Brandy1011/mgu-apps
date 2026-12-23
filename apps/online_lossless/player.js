'use strict';
/*
 * Playback through BMW's own MediaPlayer, instance OapGenericMedia (the app
 * media channel), source OAPGenericMedia -> MediaSink_Front.
 *
 * Pattern follows Active Sound's overlay.js car findings: the media engine
 * runs as another user, so the file must live in a world-readable place
 * (/tmp), not the app data dir; playFile first, then connect our source to
 * the front speakers if the media app has not routed it already (connecting
 * first made the first playFile fail ITEM_UNPLAYABLE on the G21). Only the
 * connection AudioManager confirmed for us is disconnected, after STOP.
 * FLAC support of the media engine is reported by other MGU projects
 * (mgu-media-client format list) but not yet verified on this car: playback
 * is only claimed when the player clock actually advances.
 */
const fs = require('fs');
const path = require('path');
const { readFlacHead } = require('./cover');
const { segmentErrorAction } = require('./progressive');

const COMMAND = 'org.genivi.am.commandinterface.CommandControl';
const PLAYER = 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer';
const INSTANCE = 'OapGenericMedia';
const SOURCE = 'OAPGenericMedia';
const SINK = 'MediaSink_Front';
const T = 2200;
const ok = r => r && (r.amError === 'E_OK' || r.amError === 0);
const playerOk = r => r && (r.EntError === 'OK' || r.EntError === 0 ||
    (r.EntError === undefined && !r.error));
const validId = n => Number.isInteger(n) && n > 0 && n <= 65535;
const linkId = c => (c.mainConnectionID === undefined ? c.connectionID : c.mainConnectionID);
const live = c => c.connectionState !== 'CS_DISCONNECTED' && c.connectionState !== 4;
const delay = ms => new Promise(r => setTimeout(r, ms));

/** Copy file to target with metadata removed; audio bytes untouched. */
function stripCopy(file, target) {
    return new Promise((resolve, reject) => {
        let head = Buffer.alloc(0), from = 0;
        try {
            if (/\.mp3$/i.test(file)) {
                const fd = fs.openSync(file, 'r');
                try {
                    const h = Buffer.alloc(10);
                    if (fs.readSync(fd, h, 0, 10, 0) === 10 &&
                        h.toString('ascii', 0, 3) === 'ID3') {
                        const size = ((h[6] & 0x7f) << 21) | ((h[7] & 0x7f) << 14) |
                            ((h[8] & 0x7f) << 7) | (h[9] & 0x7f);
                        from = 10 + size + ((h[5] & 0x10) ? 10 : 0);
                    }
                } finally { fs.closeSync(fd); }
            } else {
                const parsed = readFlacHead(file);
                const info = parsed.blocks[0];
                if (!info || info.type !== 0) throw new Error('no STREAMINFO');
                const blockHead = Buffer.alloc(4);
                blockHead[0] = 0x80; // STREAMINFO, last metadata block
                blockHead.writeUIntBE(info.body.length, 1, 3);
                head = Buffer.concat([Buffer.from('fLaC', 'ascii'), blockHead, info.body]);
                from = parsed.audioAt;
            }
        } catch (e) { return reject(e); }
        const ws = fs.createWriteStream(target);
        ws.on('error', reject);
        ws.write(head, err => {
            if (err) return reject(err);
            const rs = fs.createReadStream(file, { start: from });
            rs.on('error', reject);
            rs.pipe(ws);
            ws.on('finish', resolve);
        });
    });
}

class Player {
    constructor(signals, log, opts) {
        this.signals = signals; this.log = log || console;
        this.tmp = (opts && opts.tmp) || '/tmp';
        this.am = null; this.player = null;
        this.owner = null;        // connection we created: { id, source, sink }
        this.foreign = null;      // connection the media app created itself
        this.ids = null;
        this.current = null;      // { file, tmpFile, startedAt, pausedAt, pausedTotal }
        this.playerError = null;
        this.onEnded = null;      // callback when the track finishes by itself
        this.onExternalPause = null; // callback(paused): steering wheel /
        // panel / CarPlay preemption paused or resumed the BMW player
        // behind our back; internal bookkeeping alone never saw it, so
        // positionSec kept walking and watch/monitor reopened or
        // advanced the queue over the user's pause.
        this.watchTimer = null;
        this.watchBusy = false;   // watch ticks must not overlap awaits
        this.uncertain = false;
        this.playGen = 0; // superseded play() calls must not touch current
        // A cold cached FLAC can take seconds to start while the media
        // engine scans tags/picture and the disk is busy with prefetch
        // downloads; 3 s of still clock was declaring live starts dead.
        this.observeMs = (opts && opts.observeMs) || 6000;
        this.kickAtMs = (opts && opts.kickAtMs) || 2000;
        this.sampleMs = (opts && opts.sampleMs) || 250;
    }
    call(p, m, a) { return this.signals.call(p, m, a || {}, T); }
    async proxies() {
        if (!this.am) this.am = await this.signals.proxy(COMMAND, '1');
        if (!this.player) {
            const p = await this.signals.proxy(PLAYER, INSTANCE);
            try { await this.signals.on(p, 'playbackErrorEvent', e => { this.playerError = e || true; }); } catch (_) {}
            this.player = p;
        }
    }
    async list(method, key) {
        const r = await this.call(this.am, method);
        const k = ok(r) && [key, 'listConnections', 'listMainConnections'].find(x => Array.isArray(r[x]));
        if (!k) throw new Error('AudioManager：' + method + ' 不可用');
        return r[k];
    }
    async ensureIds() {
        if (this.ids) return this.ids;
        const src = await this.list('getListMainSources', 'listMainSources');
        const snk = await this.list('getListMainSinks', 'listMainSinks');
        const s = src.filter(x => x.name === SOURCE), k = snk.filter(x => x.name === SINK);
        if (s.length !== 1 || !validId(s[0].sourceID)) throw new Error(SOURCE + ' 未找到');
        if (k.length !== 1 || !validId(k[0].sinkID)) throw new Error(SINK + ' 未找到');
        this.ids = { source: s[0].sourceID, sink: k[0].sinkID };
        return this.ids;
    }
    async link() {
        const ids = await this.ensureIds();
        const before = await this.list('getListMainConnections', 'listMainConnections');
        const own = before.find(c => c.sourceID === ids.source && c.sinkID === ids.sink && live(c));
        if (own) { if (!this.owner) this.foreign = linkId(own); return; }
        let reply;
        try { reply = await this.call(this.am, 'connect', { sourceID: ids.source, sinkID: ids.sink }); }
        catch (_) { this.uncertain = true; throw new Error('音频通道连接未确认'); }
        if (!ok(reply) || !validId(reply.mainConnectionID) ||
            before.some(c => linkId(c) === reply.mainConnectionID))
            throw new Error('AudioManager 拒绝了音频通道连接' +
                (reply && reply.amError ? ' (' + reply.amError + ')' : ''));
        this.owner = { id: reply.mainConnectionID, source: ids.source, sink: ids.sink };
        this.foreign = null;
    }
    /**
     * Stage the cached file where the media engine (another user) can read
     * it. strip=true writes a metadata-free copy (FLAC: STREAMINFO + audio
     * only; MP3: no ID3): if the embedded cover/tags are what the BMW
     * parser chokes on, the stripped retry still plays.
     */
    async stage(file, strip) {
        const dir = fs.mkdtempSync(path.join(this.tmp, 'online-lossless-'));
        fs.chmodSync(dir, 0o755);
        const target = path.join(dir, 'track' + (path.extname(file) || '.flac'));
        if (strip) await stripCopy(file, target);
        else {
            // Hard link when possible: copying ~30MB on every cached play
            // was pure wait. The cache file is only ever replaced by
            // rename, so a linked staged file cannot be mutated under the
            // player.
            try { fs.linkSync(file, target); }
            catch (_) { fs.copyFileSync(file, target); }
        }
        fs.chmodSync(target, 0o644);
        return { dir, target };
    }
    unstage() {
        if (!this.current) return;
        try { fs.unlinkSync(this.current.tmpFile); } catch (_) {}
        try { fs.rmdirSync(this.current.tmpDir); } catch (_) {}
    }
    async button(name) {
        for (const action of ['PRESS', 'RELEASE']) {
            try { await this.call(this.player, 'sendButtonEvent', { button: name, action }); }
            catch (_) { /* best effort */ }
        }
    }
    async playerTime() {
        try {
            const tm = await this.player.getValue('currentItemTime', 1500);
            return tm && Number.isFinite(tm.elapsed) ? tm.elapsed : null;
        } catch (_) { return null; }
    }
    async playerState() {
        try {
            const st = await this.player.getValue('playerState', 1500);
            return st === undefined || st === null ? null :
                JSON.stringify(st).slice(0, 120);
        } catch (_) { return null; }
    }
    // The MediaPlayer enum is PLAYER_STATE_PLAY / _PAUSE / _STOP (numeric
    // 1 / 3 / 2 in that order), never "PLAYING"/"PAUSED": matching those
    // words meant the state check never recognised a playing player and
    // the PLAY kick below fired on every start, live or not.
    statePlaying(state) {
        return !!state && (/PLAYER_STATE_PLAY\b/.test(state) ||
            /PLAYING/.test(state) || state === '1');
    }
    statePaused(state) {
        return !!state && (/PLAYER_STATE_PAUSE/.test(state) ||
            /PAUSED/.test(state) || state === '3');
    }
    /**
     * Watch the player clock for proof of playback. The PLAY kick is only
     * sent when the player does not report itself playing: a blind PLAY
     * 500 ms in could pause a slow-but-live start (toggle semantics),
     * after which the clock stands still and the start is declared dead.
     * Returns { proof, elapsed, state, samples }.
     */
    async observe(current, gen, observeMs, kickAtMs) {
        const cur = current || this.current;
        const durationSec = cur && cur.durationSec > 0 ? cur.durationSec : 0;
        const endMs = durationSec > 0 ? durationSec * 1000 : Infinity;
        const windowMs = observeMs || this.observeMs;
        const kickMs = kickAtMs || this.kickAtMs;
        let last = null, elapsed = null, state = null, kicked = 0, advancing = false;
        const samples = [];
        for (let t = 0; t < windowMs && !this.playerError; t += this.sampleMs) {
            if (gen !== undefined && gen !== this.playGen)
                return { proof: false, superseded: true, elapsed, state, samples };
            await delay(this.sampleMs);
            if (gen !== undefined && gen !== this.playGen)
                return { proof: false, superseded: true, elapsed, state, samples };
            const now = await this.playerTime();
            samples.push(now);
            // elapsed is ms; a clock already at the end means the item ran
            // through with no audio route, not that it is playing. After a
            // seek-reopen the clock must also have reached the seek target,
            // otherwise pre-seek samples would fake proof at position 0.
            const seekMs = cur && cur.seekSec > 0 ? cur.seekSec * 1000 : 0;
            if (now !== null && last !== null && now > last && now < endMs) {
                advancing = true;
                if (now >= seekMs - 2500)
                    return { proof: true, elapsed: now, state, samples };
            }
            elapsed = now;
            last = now;
            if (t + this.sampleMs >= kickMs && kicked === 0) {
                kicked = 1;
                state = await this.playerState();
                if (!this.statePlaying(state) || this.statePaused(state))
                    await this.button('PLAY');
                else kicked = 2; // already playing: never toggle it off
            } else if (kicked === 1 && t + this.sampleMs >= kickMs * 2.5) {
                // First kick produced no clock: if it toggled a live start
                // off, toggle back; if the player reports playing, leave it.
                kicked = 2;
                state = await this.playerState();
                if (!this.statePlaying(state) || this.statePaused(state))
                    await this.button('PLAY');
            }
        }
        if (!state) state = await this.playerState();
        // Clock advancing but never reaching the seek target inside the
        // window: sound is playing, just not where we asked. Accept it
        // instead of stopping a sounding song and reopening in a loop.
        if (advancing && elapsed !== null && elapsed < endMs)
            return { proof: true, elapsed, state, samples };
        return { proof: false, elapsed, state, samples };
    }
    /**
     * Play a cached FLAC file. Resolves once the player clock is seen moving
     * (or after a grace period without error); rejects with a Chinese reason.
     */
    async play(file, durationSec, opts) {
        opts = opts || {};
        if (this.uncertain) throw new Error('音频通道此前未确认，请重启应用');
        const gen = ++this.playGen;
        const stale = () => gen !== this.playGen;
        // Switching tracks must not STOP first: after a STOP the player
        // needs the file again, not PLAY, and a playFile sent into the
        // STOP transition is swallowed (EntError OK, state stays STOP,
        // clock never moves - the cached-song still-clock failure, while
        // a fresh download after a long pause played fine). playFile
        // itself supersedes the current item. The previous staged file
        // is kept until the new start is proven, so the player never
        // loses the file under it mid-switch.
        clearInterval(this.watchTimer); this.watchTimer = null;
        const prev = this.current;
        this.current = null;
        const dropPrev = () => {
            if (!prev) return;
            try { fs.unlinkSync(prev.tmpFile); } catch (_) {}
            try { fs.rmdirSync(prev.tmpDir); } catch (_) {}
        };
        if (stale()) { dropPrev(); throw new Error('已切歌'); }
        await this.proxies();
        await this.ensureIds();
        if (stale()) throw new Error('已切歌');
        this.current = { file, tmpFile: null, tmpDir: null,
            startedAt: Date.now(), pausedAt: 0, pausedTotal: 0, externalPaused: false,
            durationSec: durationSec || 0,
            seekSec: opts.seekSec || 0, segmentEndSec: opts.segmentEndSec || 0,
            onSegmentEnded: opts.onSegmentEnded || null, segmentNotified: false };
        // Connection order differs per channel in the reports: Overlay wants
        // playFile-then-connect, RideTube's Media channel connect-then-playFile.
        // First try late-connect with the file as cached; if the clock never
        // moves, retry connect-first with a metadata-free copy, so embedded
        // cover/tags choking the BMW parser cannot kill a cached song.
        let lastWhy = '';
        // fastFail (prefix snapshot): the snapshot is already
        // STREAMINFO-only, so the stripped retry buys nothing, and two
        // 6 s observe windows outlast the ~8 s segment itself. One
        // attempt, short window; a moving clock is still the only proof.
        const attempts = opts.fastFail ? [{ late: true, strip: false }] :
            [{ late: true, strip: false }, { late: false, strip: true }];
        for (const attempt of attempts) {
            if (stale()) throw new Error('已切歌');
            this.playerError = null;
            this.unstage();
            let staged;
            try { staged = await this.stage(file, attempt.strip); }
            catch (e) {
                lastWhy = '暂存失败：' + (e.message || e);
                this.log.warn('[lossless] stage: ' + lastWhy);
                continue;
            }
            if (stale()) {
                try { fs.unlinkSync(staged.target); } catch (_) {}
                try { fs.rmdirSync(staged.dir); } catch (_) {}
                throw new Error('已切歌');
            }
            this.current.tmpFile = staged.target;
            this.current.tmpDir = staged.dir;
            if (!attempt.late) {
                // No STOP before the retry either (see above): connect
                // first, then playFile again on the live connection.
                try { await this.link(); } catch (e) { this.log.warn('[lossless] link: ' + e.message); }
            }
            if (stale()) throw new Error('已切歌');
            let played;
            try { played = await this.call(this.player, 'playFile', { path: staged.target, languageCode: 0 }); }
            catch (e) { played = { error: e.message }; }
            if (!playerOk(played)) {
                lastWhy = '宝马播放器拒绝了文件（' +
                    ((played && (played.EntError || played.error)) || '未知') + '）';
                this.log.warn('[lossless] ' + lastWhy + (attempt.strip ? '' : ', retrying stripped'));
                continue;
            }
            if (attempt.late) {
                try { await this.link(); } catch (e) { this.log.warn('[lossless] link: ' + e.message); }
            }
            if (opts.seekSec > 0.25) {
                // Reopen-continue: seek before judging playback, so the
                // song resumes where the prefix segment left off instead
                // of restarting. A refused seek fails the attempt (the
                // stripped retry gets its chance) rather than replaying
                // from 0 and lying about the position.
                let seeked;
                try {
                    seeked = await this.call(this.player, 'setTime',
                        { newTimeElapsed: Math.round(opts.seekSec * 1000) });
                } catch (e) { seeked = { error: e.message }; }
                if (!playerOk(seeked)) {
                    lastWhy = '续播定位失败（' +
                        ((seeked && (seeked.EntError || seeked.error)) || '未知') + '）';
                    this.log.warn('[lossless] ' + lastWhy);
                    continue;
                }
            }
            const seen = await this.observe(this.current, gen,
                opts.fastFail ? (opts.observeMs || 3000) : 0,
                opts.fastFail ? (opts.kickAtMs || 1000) : 0);
            if (stale() || seen.superseded) throw new Error('已切歌');
            if (seen.proof) {
                // Align progress/lyrics with the player's own clock, not
                // with when we asked: a slow start is not song progress.
                this.current.startedAt = Date.now() - (seen.elapsed || 0);
                dropPrev();
                this.watch();
                return true;
            }
            lastWhy = this.playerError ?
                '宝马播放器报错：' + (typeof this.playerError === 'object' ?
                    JSON.stringify(this.playerError).slice(0, 120) : String(this.playerError)) :
                '宝马播放器没出声（时钟不动）';
            this.log.warn('[lossless] attempt late=' + attempt.late + ' strip=' + attempt.strip +
                ' failed: ' + lastWhy + ' state=' + seen.state +
                ' samples=' + seen.samples.join(','));
        }
        // Silent with a still clock is a failure, not playback: say so
        // instead of showing 播放中.
        dropPrev();
        if (!stale()) await this.stop(false, true);
        throw new Error(lastWhy || '宝马播放器没出声（时钟不动）');
    }
    watch() {
        clearInterval(this.watchTimer);
        const cur = this.current;
        const gen = this.playGen;
        this.watchTimer = setInterval(async () => {
            // No overlapping ticks: the state poll below can take longer
            // than the interval, and two ticks racing stop()/onEnded
            // could advance the queue twice or over a fresh track.
            if (this.watchBusy) return;
            if (!cur || this.current !== cur) return;
            this.watchBusy = true;
            try {
                const segElapsed = this.positionSec();
                const nearSegmentEnd = cur.segmentEndSec > 0 &&
                    segElapsed >= cur.segmentEndSec - 8;
                if (cur.pausedAt) {
                    // Resumed behind our back (steering wheel / panel)?
                    // Grace period: our own PAUSE may not have landed in
                    // the reported state yet. Segment EOF is not a pause
                    // anyone resumes from here.
                    if (Date.now() - cur.pausedAt > 2000) {
                        const state = await this.playerState();
                        if (this.current === cur && cur.pausedAt &&
                            this.statePlaying(state) && !this.statePaused(state)) {
                            cur.pausedTotal += Date.now() - cur.pausedAt;
                            cur.pausedAt = 0;
                            cur.externalPaused = false;
                            if (this.onExternalPause) {
                                try { this.onExternalPause(false); } catch (_) {}
                            }
                        }
                    }
                    return;
                }
                if (cur.segmentEndSec > 0 && !cur.segmentNotified &&
                    segElapsed >= cur.segmentEndSec - 0.2) {
                    // Prefix snapshot ran out while the download continues:
                    // that is buffering, not the end of the song. Never let
                    // it advance the queue.
                    cur.segmentNotified = true;
                    this.playerError = null;
                    if (cur.onSegmentEnded) {
                        try { cur.onSegmentEnded(); } catch (_) {}
                    }
                    return;
                }
                if (this.playerError) {
                    if (segmentErrorAction(segElapsed, cur.segmentEndSec) === 'segment') {
                        cur.segmentNotified = true;
                        this.playerError = null;
                        if (cur.onSegmentEnded) {
                            try { cur.onSegmentEnded(); } catch (_) {}
                        }
                        return;
                    }
                    const cb = this.onEnded; await this.stop(false);
                    // stop() bumped playGen once; anything beyond that is
                    // a newer track/stop whose queue must not be advanced
                    // by this stale callback (rapid track switching).
                    if (cb && this.playGen === gen + 1) cb(new Error('播放出错'));
                    return;
                }
                // External pause: the BMW player reports PAUSE while our
                // bookkeeping thinks it is playing. Freeze position and
                // tell the app, so reopen/advance cannot override it.
                // A PAUSE with the player clock already at the segment
                // end is just the snapshot EOF, not a user pause.
                if (!cur.segmentNotified) {
                    const state = await this.playerState();
                    if (this.current !== cur || cur.pausedAt) return;
                    let eofPause = false;
                    if (this.statePaused(state) && cur.segmentEndSec > 0) {
                        const tm = await this.playerTime();
                        eofPause = tm !== null ?
                            tm >= (cur.segmentEndSec - 2) * 1000 : nearSegmentEnd;
                    }
                    if (this.statePaused(state) && !eofPause &&
                        this.current === cur && !cur.pausedAt) {
                        cur.pausedAt = Date.now();
                        cur.externalPaused = true;
                        if (this.onExternalPause) {
                            try { this.onExternalPause(true); } catch (_) {}
                        }
                        return;
                    }
                }
                const elapsed = this.positionSec();
                const durationSec = cur.durationSec || 0;
                if (durationSec > 0 && elapsed >= durationSec + 2) {
                    const cb = this.onEnded; await this.stop(false);
                    if (cb && this.playGen === gen + 1) cb(null);
                }
            } finally { this.watchBusy = false; }
        }, 1000);
    }
    positionSec() {
        if (!this.current) return 0;
        const end = this.current.pausedAt || Date.now();
        const pos = Math.max(0,
            (end - this.current.startedAt - this.current.pausedTotal) / 1000);
        // A prefix segment cannot play past its buffered end; cap so
        // lyrics/progress freeze while buffering instead of running ahead.
        return this.current.segmentEndSec > 0 ?
            Math.min(pos, this.current.segmentEndSec) : pos;
    }
    /** Resume bookkeeping without a PLAY button (segment already at EOF). */
    markResumed() {
        if (!this.current || !this.current.pausedAt) return;
        this.current.pausedTotal += Date.now() - this.current.pausedAt;
        this.current.pausedAt = 0;
        this.current.externalPaused = false;
    }
    get playing() { return !!this.current && !this.current.pausedAt; }
    get paused() { return !!this.current && !!this.current.pausedAt; }
    async pause() {
        const cur = this.current;
        if (!cur || cur.pausedAt) return;
        await this.button('PAUSE');
        // Only stamp the pause we sent: a track switch or an external
        // resume during the button round-trip must not be overwritten.
        if (this.current === cur && !cur.pausedAt) {
            cur.pausedAt = Date.now();
            cur.externalPaused = false;
        }
    }
    async resume() {
        const cur = this.current;
        if (!cur || !cur.pausedAt) return;
        const pausedAt = cur.pausedAt;
        await this.button('PLAY');
        if (this.current === cur && cur.pausedAt === pausedAt) {
            cur.pausedTotal += Date.now() - pausedAt;
            cur.pausedAt = 0;
            cur.externalPaused = false;
        }
    }
    /** Stop playback; disconnect only our own connection. keepLink for track changes. */
    async stop(disconnect, keepGen) {
        if (!keepGen) this.playGen++;
        clearInterval(this.watchTimer); this.watchTimer = null;
        const had = !!this.current;
        this.unstage();
        this.current = null;
        if (had && this.player) await this.button('STOP');
        if (disconnect !== false && this.owner && this.am) {
            try {
                const links = await this.list('getListMainConnections', 'listMainConnections');
                if (links.some(c => linkId(c) === this.owner.id && live(c))) {
                    const r = await this.call(this.am, 'disconnect', { mainConnectionID: this.owner.id });
                    if (!ok(r)) this.log.warn('[lossless] disconnect refused');
                }
            } catch (e) { this.log.warn('[lossless] disconnect: ' + e.message); }
            this.owner = null;
        }
    }
}

module.exports = { Player, PLAYER, INSTANCE, SOURCE, SINK, stripCopy };
