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
        this.watchTimer = null;
        this.uncertain = false;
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
    /** Copy the cached FLAC where the media engine (another user) can read it. */
    stage(file) {
        const dir = fs.mkdtempSync(path.join(this.tmp, 'online-lossless-'));
        fs.chmodSync(dir, 0o755);
        const target = path.join(dir, 'track' + (path.extname(file) || '.flac'));
        // Hard link when possible: copying ~30MB on every cached play was
        // pure wait. The cache file is only ever replaced by rename, so a
        // linked staged file can never be mutated under the player.
        try { fs.linkSync(file, target); }
        catch (_) { fs.copyFileSync(file, target); }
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
    /**
     * Play a cached FLAC file. Resolves once the player clock is seen moving
     * (or after a grace period without error); rejects with a Chinese reason.
     */
    async play(file, durationSec) {
        if (this.uncertain) throw new Error('音频通道此前未确认，请重启应用');
        await this.stop(false);
        await this.proxies();
        await this.ensureIds();
        const staged = this.stage(file);
        this.playerError = null;
        this.current = { file, tmpFile: staged.target, tmpDir: staged.dir,
            startedAt: Date.now(), pausedAt: 0, pausedTotal: 0, durationSec: durationSec || 0 };
        // Connection order differs per channel in the reports: Overlay wants
        // playFile-then-connect, RideTube's Media channel connect-then-playFile.
        // Try late-connect first; if the clock never moves, retry the other way.
        let proof = false;
        for (const late of [true, false]) {
            this.playerError = null;
            if (!late) {
                await this.button('STOP');
                try { await this.link(); } catch (e) { this.log.warn('[lossless] link: ' + e.message); }
            }
            let played;
            try { played = await this.call(this.player, 'playFile', { path: staged.target, languageCode: 0 }); }
            catch (e) { played = { error: e.message }; }
            if (!playerOk(played)) {
                const why = played && (played.EntError || played.error) || '未知';
                if (late) { this.log.warn('[lossless] playFile refused (' + why + '), retrying connect-first'); continue; }
                await this.stop(false);
                throw new Error('宝马播放器拒绝了文件（' + why + '）');
            }
            if (late) {
                try { await this.link(); } catch (e) { this.log.warn('[lossless] link: ' + e.message); }
            }
            this.current.startedAt = Date.now();
            let last = null;
            for (let t = 0; t < 3000 && !this.playerError && !proof; t += 250) {
                await delay(250);
                const now = await this.playerTime();
                // elapsed is ms; a clock already at the end means the item
                // ran through with no audio route, not that it is playing
                const endMs = this.current.durationSec > 0 ? this.current.durationSec * 1000 : Infinity;
                if (now !== null && last !== null && now > last && now < endMs) proof = true;
                if (!proof && t === 500) await this.button('PLAY');
                last = now;
            }
            if (proof) break;
            if (late) this.log.warn('[lossless] clock still, retrying connect-first');
        }
        if (this.playerError) {
            const why = typeof this.playerError === 'object' ?
                JSON.stringify(this.playerError).slice(0, 120) : String(this.playerError);
            await this.stop(false);
            throw new Error('宝马播放器报错：' + why);
        }
        if (!proof) {
            // Silent with a still clock is a failure, not playback: say so
            // so the caller can fall back instead of showing 播放中.
            await this.stop(false);
            throw new Error('宝马播放器没出声（时钟不动）');
        }
        this.watch();
        return proof;
    }
    watch() {
        clearInterval(this.watchTimer);
        this.watchTimer = setInterval(async () => {
            if (!this.current || this.current.pausedAt) return;
            if (this.playerError) {
                const cb = this.onEnded; await this.stop(false);
                if (cb) cb(new Error('播放出错'));
                return;
            }
            const elapsed = this.positionSec();
            if (this.current.durationSec > 0 && elapsed >= this.current.durationSec + 2) {
                const cb = this.onEnded; await this.stop(false);
                if (cb) cb(null);
            }
        }, 1000);
    }
    positionSec() {
        if (!this.current) return 0;
        const end = this.current.pausedAt || Date.now();
        return Math.max(0, (end - this.current.startedAt - this.current.pausedTotal) / 1000);
    }
    get playing() { return !!this.current && !this.current.pausedAt; }
    get paused() { return !!this.current && !!this.current.pausedAt; }
    async pause() {
        if (!this.current || this.current.pausedAt) return;
        await this.button('PAUSE');
        this.current.pausedAt = Date.now();
    }
    async resume() {
        if (!this.current || !this.current.pausedAt) return;
        await this.button('PLAY');
        this.current.pausedTotal += Date.now() - this.current.pausedAt;
        this.current.pausedAt = 0;
    }
    /** Stop playback; disconnect only our own connection. keepLink for track changes. */
    async stop(disconnect) {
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

module.exports = { Player, PLAYER, INSTANCE, SOURCE, SINK };
