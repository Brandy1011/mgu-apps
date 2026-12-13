'use strict';
/*
 * Synchronised lyrics from NetEase Cloud Music, asked when QQ Music
 * has no usable match and before the Kugou fallback. Search uses the
 * eapi cloudsearch (AES-128-ECB encrypted `params`, plain JSON back),
 * word-timed YRC from eapi song/lyric/v1, plain line LRC from the
 * legacy music.163.com endpoint when a matched song has no YRC.
 * Ported from the EeveeSpotify NetEase repository (verified there).
 *
 * A result is only accepted when BOTH title and artist match (same
 * normalisation as QQ: Traditional->Simplified, punctuation dropped;
 * displayed lyrics are converted to Simplified in engine.js) and, when
 * both lengths are known, the recording lengths agree within 10 s.
 *
 * YRC lines are [lineStart,lineDuration](wordStart,wordDur,0)word...
 * with absolute word ms; JSON credit lines carry no timed tag and are
 * skipped. Words ride along with the degraded line shape.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const lrc = require('./lrc.js');
const { plainTitle } = require('./lrclib.js');
const { matchSongs, artistAliases } = require('./qq_lyrics.js');

const EAPI_HOST = 'interface.music.163.com';
const LEGACY_HOST = 'music.163.com';
const CACHE_DIR = 'netease-lyrics-cache';
const CACHE_MAX = 300;
const NEGATIVE_MS = 24 * 3600 * 1000;
const BUDGET_MS = 10000;
const MAX_LINES = 2000;
const ID = /^[A-Za-z0-9]{8,48}$/;
const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
        '(KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    Referer: 'https://music.163.com/',
    Cookie: 'os=pc; appver=3.0.0;',
};

function parseJson(text) { try { return JSON.parse(text); } catch (_) { return null; } }
function query(fields) {
    return Object.keys(fields).filter(k => fields[k] !== '' && fields[k] != null)
        .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(fields[k])).join('&');
}

/** NetEase eapi `params`: AES-128-ECB over the signed plain text, hex uppercase. */
function eapiParams(urlPath, object) {
    const sorted = {};
    Object.keys(object).sort().forEach(k => { sorted[k] = object[k]; });
    const text = JSON.stringify(sorted);
    const digest = crypto.createHash('md5')
        .update('nobody' + urlPath + 'use' + text + 'md5forencrypt', 'utf8').digest('hex');
    const plain = urlPath + '-36cd479b6b5-' + text + '-36cd479b6b5-' + digest;
    const cipher = crypto.createCipheriv('aes-128-ecb', Buffer.from('e82ckenh8dichen8', 'utf8'), null);
    return Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString('hex').toUpperCase();
}

/** One cloudsearch song -> matchSongs shape plus id, or null. */
function songOf(record) {
    if (!record || typeof record !== 'object') return null;
    const name = record.name;
    const id = Number(record.id);
    if (typeof name !== 'string' || !name || !Number.isFinite(id) || id <= 0) return null;
    const artists = Array.isArray(record.ar) ? record.ar
        : (Array.isArray(record.artists) ? record.artists : []);
    const singers = artists.map(a => (a && typeof a.name === 'string' ? a.name : '')).filter(Boolean);
    // dt is not trusted as the recording length for the length filter
    // (overseas answers carry shortened/preview lengths); title+artist
    // still both match.
    return { id: Math.floor(id), name, singers, intervalMs: 0 };
}

/**
 * YRC text -> [{ t, text, words: [{ t, d, text }] }] sorted by time.
 * Word times are absolute ms.
 */
function parseYrc(content) {
    const out = [];
    String(content || '').split(/\r?\n/).forEach(raw => {
        const line = raw.trim();
        const head = /^\[(\d+),(\d+)\]/.exec(line);
        if (!head || out.length >= MAX_LINES) return;
        const start = Number(head[1]);
        const rest = line.slice(head[0].length);
        const words = [];
        const wordRe = /\((\d+),(\d+),\d+\)([^(]*)/g;
        let m;
        while ((m = wordRe.exec(rest))) {
            if (!m[3]) continue;
            words.push({ t: Number(m[1]), d: Number(m[2]), text: m[3] });
        }
        const text = lrc.clean(words.length ? words.map(w => w.text).join('')
            : rest.replace(/\(\d+,\d+,\d+\)/g, ''));
        if (!text) return;
        out.push({ t: start, text, words });
    });
    out.sort((a, b) => a.t - b.t);
    return out;
}

class NetEaseLyrics {
    constructor(dataDir, http, log, options) {
        options = options || {};
        this.http = http;
        this.log = log || console;
        this.now = options.now || Date.now;
        this.sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
        this.budgetMs = options.budgetMs || BUDGET_MS;
        this.dir = path.join(dataDir, CACHE_DIR);
        this.memory = new Map();
        this.pending = new Map();
        this.lastError = '';
    }
    _key(track) { return track.id && ID.test(track.id) ? track.id : null; }
    _file(key) { return path.join(this.dir, key + '.json'); }
    _read(key) {
        if (!key) return null;
        let v = null;
        try { v = parseJson(fs.readFileSync(this._file(key), 'utf8')); } catch (_) { return null; }
        if (!v || v.v !== 1 || typeof v.status !== 'string') return null;
        if (v.status === 'synced') {
            const lines = Array.isArray(v.lines) ? v.lines.filter(l =>
                l && typeof l.t === 'number' && typeof l.text === 'string') : [];
            return lines.some(l => l.text) ? { status: 'synced', lines, source: v.source || 'netease', cached: true } : null;
        }
        if (this.now() - (Number(v.at) || 0) > NEGATIVE_MS) return null;
        return { status: v.status, lines: [], source: 'netease', cached: true };
    }
    _write(key, res) {
        if (!key) return;
        try {
            if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, 0o700);
            const tmp = this._file(key) + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify({ v: 1, at: this.now(), status: res.status,
                source: res.source || 'netease', lines: res.lines || [] }), { mode: 0o600 });
            fs.renameSync(tmp, this._file(key));
            this._prune();
        } catch (e) { this.log.warn('netease lyrics cache: ' + (e.code || e.message)); }
    }
    _prune() {
        let names;
        try { names = fs.readdirSync(this.dir).filter(n => /\.json$/.test(n)); } catch (_) { return; }
        if (names.length <= CACHE_MAX) return;
        names.map(n => {
            let t = 0;
            try { t = fs.statSync(path.join(this.dir, n)).mtimeMs || 0; } catch (_) {}
            return { n, t };
        }).sort((a, b) => a.t - b.t).slice(0, names.length - CACHE_MAX)
            .forEach(e => { try { fs.unlinkSync(path.join(this.dir, e.n)); } catch (_) {} });
    }
    clearCache() {
        this.memory.clear();
        let removed = 0;
        try {
            fs.readdirSync(this.dir).filter(n => /\.json$/.test(n))
                .forEach(n => { try { fs.unlinkSync(path.join(this.dir, n)); removed++; } catch (_) {} });
        } catch (_) {}
        return removed;
    }
    _request(o, deadline) {
        const remaining = deadline - this.now();
        if (remaining <= 0) {
            const e = new Error('NetEase lyrics budget exceeded');
            e.code = 'NETEASE_BUDGET';
            return Promise.reject(e);
        }
        o.headers = Object.assign({}, HEADERS, o.headers || {});
        o.timeoutMs = Math.max(1000, Math.min(9000, remaining));
        return this.http.request(o);
    }
    _eapi(pathname, urlPath, object, deadline) {
        return this._request({ method: 'POST', host: EAPI_HOST, path: pathname,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: query({ params: eapiParams(urlPath, object) }) }, deadline).then(res => {
            if (res.status !== 200) {
                const e = new Error('NetEase eapi HTTP ' + res.status);
                e.code = 'HTTP'; e.status = res.status;
                throw e;
            }
            return parseJson(res.body);
        });
    }
    _search(keyword, deadline) {
        return this._eapi('/eapi/cloudsearch/pc', '/api/cloudsearch/pc',
            { s: keyword, type: 1, limit: 10, offset: 0, total: true }, deadline).then(json => {
            const list = json && json.result && json.result.songs;
            return (Array.isArray(list) ? list : []).map(songOf).filter(Boolean);
        });
    }
    /** Word-timed YRC lines for a song id, or [] when NetEase has none. */
    _yrcLines(songId, deadline) {
        return this._eapi('/eapi/song/lyric/v1', '/api/song/lyric/v1',
            { id: songId, lv: -1, kv: -1, tv: -1, yv: -1, rv: -1 }, deadline).then(json => {
            const yrc = json && json.yrc && json.yrc.lyric;
            return typeof yrc === 'string' && yrc ? parseYrc(yrc) : [];
        });
    }
    /** Plain line LRC for a song id (matched song without YRC), or []. */
    _lrcLines(songId, deadline) {
        const pathname = '/api/song/lyric?' + query({ os: 'pc', id: songId, lv: -1, kv: -1, tv: -1 });
        return this._request({ method: 'GET', host: LEGACY_HOST, path: pathname }, deadline).then(res => {
            if (res.status !== 200) return [];
            const json = parseJson(res.body);
            const text = json && json.lrc && json.lrc.lyric;
            if (typeof text !== 'string' || !text) return [];
            const lines = lrc.parse(text);
            return lines.some(l => l.text) ? lines : [];
        });
    }
    _songLyrics(songs, index, deadline) {
        if (index >= songs.length || index >= 3) return Promise.resolve(null);
        const song = songs[index];
        return this._yrcLines(song.id, deadline).then(lines => {
            if (lines.some(l => l.text))
                return { status: 'synced', lines, source: 'netease-yrc' };
            return this._lrcLines(song.id, deadline).then(lrcLines => {
                if (lrcLines.some(l => l.text))
                    return { status: 'synced', lines: lrcLines, source: 'netease-lrc' };
                return this._songLyrics(songs, index + 1, deadline);
            });
        });
    }
    _fetch(track) {
        const deadline = this.now() + this.budgetMs;
        const title = plainTitle(track.title || '');
        const keywords = [];
        artistAliases(track.artist).map(a => title + ' ' + a).concat([title]).forEach(k => {
            k = k.trim();
            if (k && keywords.indexOf(k) < 0) keywords.push(k);
        });
        const attempt = index => {
            if (index >= keywords.length) return Promise.resolve({ status: 'none', lines: [], source: 'netease' });
            return this._search(keywords[index], deadline).then(songs => {
                // NetEase search sometimes answers empty and recovers a moment later.
                if (!songs.length && deadline - this.now() > 3000)
                    return this.sleep(800).then(() => this._search(keywords[index], deadline));
                return songs;
            }).then(songs => {
                const matched = matchSongs(songs, track);
                if (!matched.length) return attempt(index + 1);
                return this._songLyrics(matched, 0, deadline).then(res =>
                    res || { status: 'none', lines: [], source: 'netease' });
            });
        };
        return attempt(0).catch(error => {
            if (error && error.code === 'NETEASE_BUDGET') return { status: 'none', lines: [], source: 'netease' };
            throw error;
        });
    }
    /** -> Promise<{ status: 'synced' | 'none', lines, source}> (same shape as qq_lyrics.js) */
    get(track) {
        const key = this._key(track) || (track.title + '\n' + track.artist + '\n' + track.durationMs);
        if (this.memory.has(key)) return Promise.resolve(this.memory.get(key));
        if (this.pending.has(key)) return this.pending.get(key);
        const cached = this._read(this._key(track));
        if (cached) { this.memory.set(key, cached); return Promise.resolve(cached); }
        const job = this._fetch(track).then(res => {
            this.pending.delete(key);
            this.lastError = '';
            this._write(this._key(track), res);
            this.memory.set(key, res);
            if (this.memory.size > 40) this.memory.delete(this.memory.keys().next().value);
            return res;
        }, error => {
            this.pending.delete(key);
            this.lastError = String(error && (error.message || error.code) || error);
            throw error;
        });
        this.pending.set(key, job);
        return job;
    }
}

module.exports = { NetEaseLyrics, eapiParams, songOf, parseYrc, EAPI_HOST, LEGACY_HOST, CACHE_MAX };
