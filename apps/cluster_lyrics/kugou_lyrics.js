'use strict';
/*
 * Synchronised lyrics from Kugou Music, the fallback when QQ Music has
 * no usable match. Candidates come from krcs.kugou.com/search (keyword
 * "<artist> - <title>"), lyrics from lyrics.kugou.com/download with
 * fmt=krc (word-timed, degraded to lines) or fmt=lrc when KRC is
 * absent/undecodable. Ported from the EeveeSpotify Kugou repository,
 * which is verified on-device there.
 *
 * A result is only accepted when BOTH title and artist match (same
 * normalisation as QQ: Traditional->Simplified, punctuation dropped;
 * displayed lyrics are converted to Simplified in engine.js) and, when
 * both lengths are known, the recording lengths agree within 10 s.
 *
 * KRC decode: skip the 4-byte "krc1" header, XOR with the fixed 16-byte
 * key, zlib-inflate, UTF-8. KRC word offsets are relative to the line
 * start (<offset,duration,0>word); absolute word times are kept
 * alongside the degraded line shape.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const lrc = require('./lrc.js');
const { plainTitle } = require('./lrclib.js');
const { matchSongs, artistAliases } = require('./qq_lyrics.js');

const SEARCH_HOST = 'krcs.kugou.com';
const LYRIC_HOST = 'lyrics.kugou.com';
const CACHE_DIR = 'kugou-lyrics-cache';
const CACHE_MAX = 300;
const NEGATIVE_MS = 24 * 3600 * 1000;
const BUDGET_MS = 10000;
const MAX_LINES = 2000;
const ID = /^[A-Za-z0-9]{8,48}$/;
const KRC_KEY = Buffer.from([0x40, 0x47, 0x61, 0x77, 0x5E, 0x32, 0x74, 0x47,
    0x51, 0x36, 0x31, 0x2D, 0xCE, 0xD2, 0x6E, 0x69]);
const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
        '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
};

function parseJson(text) { try { return JSON.parse(text); } catch (_) { return null; } }
function query(fields) {
    return Object.keys(fields).filter(k => fields[k] !== '' && fields[k] != null)
        .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(fields[k])).join('&');
}
function stringField(item, keys) {
    for (let i = 0; i < keys.length; i++) {
        const v = item[keys[i]];
        if (typeof v === 'string' && v) return v;
        if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    }
    return '';
}
function intField(item, keys) {
    for (let i = 0; i < keys.length; i++) {
        const v = Number(item[keys[i]]);
        if (Number.isFinite(v) && v > 0) return Math.floor(v);
    }
    return 0;
}

/** One krcs candidate -> matchSongs shape plus download ids, or null. */
function candidateOf(item) {
    if (!item || typeof item !== 'object') return null;
    const id = stringField(item, ['id']);
    const accesskey = stringField(item, ['accesskey', 'accessKey']);
    const name = stringField(item, ['song', 'songname', 'name', 'title']);
    const singer = stringField(item, ['singer', 'singername', 'artist', 'author']);
    if (!id || !accesskey || !name) return null;
    // Candidate duration is not the recording length (live check:
    // 青花瓷 candidates report ~142 s for a 239 s song), so it must not
    // feed matchSongs' length filter; title+artist still both match.
    return { id, accesskey, name, singers: singer ? [singer] : [], intervalMs: 0 };
}

/** KRC payload (base64-decoded) -> UTF-8 text, or null. */
function decryptKrc(data) {
    if (!data || data.length <= 4 || data.slice(0, 4).toString('utf8') !== 'krc1') return null;
    const cipher = Buffer.alloc(data.length - 4);
    for (let i = 0; i < cipher.length; i++) cipher[i] = data[i + 4] ^ KRC_KEY[i % KRC_KEY.length];
    let text;
    try { text = zlib.inflateSync(cipher).toString('utf8'); } catch (_) { return null; }
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return text.trim() ? text : null;
}

/**
 * KRC text -> [{ t, text, words: [{ t, d, text }] }] sorted by time.
 * Lines are [lineStart,lineDuration]<offset,duration,0>word... with
 * word offsets relative to the line start. Metadata headers ([ti:],
 * [language:], ...) carry no [start,duration] tag and are skipped.
 */
function parseKrc(content) {
    const out = [];
    String(content || '').split(/\r?\n/).forEach(raw => {
        const line = raw.trim();
        const head = /^\[(\d+),(\d+)\]/.exec(line);
        if (!head || out.length >= MAX_LINES) return;
        const start = Number(head[1]);
        const rest = line.slice(head[0].length);
        const words = [];
        const wordRe = /<(\d+),(\d+),\d+>([^<]*)/g;
        let m;
        while ((m = wordRe.exec(rest))) {
            if (!m[3]) continue;
            words.push({ t: start + Number(m[1]), d: Number(m[2]), text: m[3] });
        }
        const text = lrc.clean(words.length ? words.map(w => w.text).join('')
            : rest.replace(/<\d+,\d+,\d+>/g, ''));
        if (!text) return;
        out.push({ t: start, text, words });
    });
    out.sort((a, b) => a.t - b.t);
    return out;
}

class KugouLyrics {
    constructor(dataDir, http, log, options) {
        options = options || {};
        this.http = http;
        this.log = log || console;
        this.now = options.now || Date.now;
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
            return lines.some(l => l.text) ? { status: 'synced', lines, source: v.source || 'kugou', cached: true } : null;
        }
        if (this.now() - (Number(v.at) || 0) > NEGATIVE_MS) return null;
        return { status: v.status, lines: [], source: 'kugou', cached: true };
    }
    _write(key, res) {
        if (!key) return;
        try {
            if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, 0o700);
            const tmp = this._file(key) + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify({ v: 1, at: this.now(), status: res.status,
                source: res.source || 'kugou', lines: res.lines || [] }), { mode: 0o600 });
            fs.renameSync(tmp, this._file(key));
            this._prune();
        } catch (e) { this.log.warn('kugou lyrics cache: ' + (e.code || e.message)); }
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
            const e = new Error('Kugou lyrics budget exceeded');
            e.code = 'KUGOU_BUDGET';
            return Promise.reject(e);
        }
        o.headers = Object.assign({}, HEADERS, o.headers || {});
        o.timeoutMs = Math.max(1000, Math.min(9000, remaining));
        return this.http.request(o);
    }
    _search(keyword, deadline) {
        const pathname = '/search?' + query({ ver: 1, man: 'yes', client: 'mobi', keyword });
        return this._request({ method: 'GET', host: SEARCH_HOST, path: pathname }, deadline).then(res => {
            if (res.status !== 200) {
                const e = new Error('Kugou search HTTP ' + res.status);
                e.code = 'HTTP'; e.status = res.status;
                throw e;
            }
            const json = parseJson(res.body);
            const list = json && json.candidates;
            return (Array.isArray(list) ? list : []).map(candidateOf).filter(Boolean);
        });
    }
    /** Raw lyric payload for one candidate: fmt=krc binary, fmt=lrc text. */
    _download(candidate, fmt, deadline) {
        const pathname = '/download?' + query({ ver: 1, client: 'pc', id: candidate.id,
            accesskey: candidate.accesskey, fmt, charset: 'utf8' });
        return this._request({ method: 'GET', host: LYRIC_HOST, path: pathname }, deadline).then(res => {
            if (res.status !== 200) return null;
            const json = parseJson(res.body);
            if (!json || typeof json.content !== 'string' || !json.content) return null;
            const data = Buffer.from(json.content, 'base64');
            return data.length ? data : null;
        });
    }
    _candidateLyrics(candidates, index, deadline) {
        if (index >= candidates.length || index >= 3) return Promise.resolve(null);
        const candidate = candidates[index];
        const next = () => this._candidateLyrics(candidates, index + 1, deadline);
        return this._download(candidate, 'krc', deadline).then(data => {
            const text = data && decryptKrc(data);
            const lines = text ? parseKrc(text) : [];
            if (lines.some(l => l.text))
                return { status: 'synced', lines, source: 'kugou-krc' };
            return this._download(candidate, 'lrc', deadline).then(lrcData => {
                const lrcLines = lrcData ? lrc.parse(lrcData.toString('utf8')) : [];
                if (lrcLines.some(l => l.text))
                    return { status: 'synced', lines: lrcLines, source: 'kugou-lrc' };
                return next();
            });
        });
    }
    _fetch(track) {
        const deadline = this.now() + this.budgetMs;
        const title = plainTitle(track.title || '');
        const keywords = [];
        // "<artist> - <title>" per artist alias (the shape krcs expects),
        // plain title last.
        artistAliases(track.artist).map(a => a + ' - ' + title).concat([title]).forEach(k => {
            k = k.trim();
            if (k && keywords.indexOf(k) < 0) keywords.push(k);
        });
        const attempt = index => {
            if (index >= keywords.length) return Promise.resolve({ status: 'none', lines: [], source: 'kugou' });
            return this._search(keywords[index], deadline).then(candidates => {
                const matched = matchSongs(candidates, track);
                if (!matched.length) return attempt(index + 1);
                return this._candidateLyrics(matched, 0, deadline).then(res =>
                    res || { status: 'none', lines: [], source: 'kugou' });
            });
        };
        return attempt(0).catch(error => {
            if (error && error.code === 'KUGOU_BUDGET') return { status: 'none', lines: [], source: 'kugou' };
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

module.exports = { KugouLyrics, candidateOf, decryptKrc, parseKrc, SEARCH_HOST, LYRIC_HOST, CACHE_MAX };
