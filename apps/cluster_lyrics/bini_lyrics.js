'use strict';
/*
 * Synchronised lyrics from BiniLyrics (Apple Music TTML), the last
 * fallback after QQ Music, NetEase and Kugou. The Vitrine source asks
 * lyrics-api.binimum.org, which now redirects to lrc.red; the car
 * uplink does not follow redirects, so this asks lrc.red directly:
 * search at /api/v1?track=&artist=&duration=, then the TTML file the
 * result links to (/s/<ISRC>.ttml). No ISRC is needed: the car only
 * knows title, artist and duration from CarPlay, and the search by
 * name is the path Vitrine itself falls back to without one.
 *
 * A result is only accepted when BOTH title and artist match (the
 * shared matchSongs rules: Traditional->Simplified, strict pass then
 * the relaxed passes, lengths within tolerance) and it is not a
 * live/remix/accompaniment cut the track itself does not claim to
 * be: Bini files those under the plain title and their timings are
 * another recording's. Word-timed TTML is degraded to lines, with
 * the word timings kept alongside like QQ QRC. The head's
 * translations and transliterations are ignored (they live in
 * <text> elements, never in the body's <p> lines).
 */
const fs = require('fs');
const path = require('path');
const lrc = require('./lrc.js');
const { plainTitle } = require('./lrclib.js');
const { matchSongs, artistAliases } = require('./qq_lyrics.js');
const { toSimplified } = require('./simplify.js');

const HOST = 'lrc.red';
const CACHE_DIR = 'bini-lyrics-cache';
const CACHE_MAX = 300;
const NEGATIVE_MS = 24 * 3600 * 1000;
const BUDGET_MS = 10000;
const MAX_LINES = 2000;
const ID = /^[A-Za-z0-9]{8,48}$/;
const TTML_URL = /^https:\/\/lrc\.red(\/s\/[A-Za-z0-9]+\.ttml)$/;
const OTHER_CUT = /live|现场|演唱会|remix|dj版|伴奏|纯音乐|karaoke|sped|slowed|加速|减速/i;
const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
        '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
};

function parseJson(text) { try { return JSON.parse(text); } catch (_) { return null; } }
function query(fields) {
    return Object.keys(fields).filter(k => fields[k] !== '' && fields[k] != null)
        .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(fields[k])).join('&');
}

/** One search result -> matchSongs shape plus the TTML path, or null. */
function candidateOf(item) {
    if (!item || typeof item !== 'object') return null;
    const name = typeof item.track_name === 'string' ? item.track_name : '';
    const singer = typeof item.artist_name === 'string' ? item.artist_name : '';
    const url = typeof item.lyricsUrl === 'string' ? TTML_URL.exec(item.lyricsUrl) : null;
    if (!name || !url) return null;
    const seconds = Number(item.duration) || 0;
    return { name, singers: singer ? [singer] : [],
        intervalMs: seconds > 0 ? Math.round(seconds * 1000) : 0,
        album: typeof item.album_name === 'string' ? item.album_name : '',
        timing: item.timing_type === 'word' ? 'word' : 'line',
        ttmlPath: url[1] };
}

/** TTML clock ("24.340", "3:16.687", "1:02:03.456", "1.5s", "500ms") -> ms, or -1. */
function msOfClock(clock) {
    let text = String(clock || '').trim();
    if (!text) return -1;
    let scale = 1000;
    if (/ms$/.test(text)) { scale = 1; text = text.slice(0, -2); }
    else if (/s$/.test(text)) text = text.slice(0, -1);
    const parts = text.split(':');
    if (parts.length > 3) return -1;
    let total = 0;
    for (let i = 0; i < parts.length; i++) {
        if (!/^\d+(\.\d+)?$/.test(parts[i])) return -1;
        total = total * 60 + Number(parts[i]);
    }
    return Math.round(total * (parts.length > 1 ? 1000 : scale));
}

function decodeEntities(text) {
    return String(text)
        .replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (m, dec) => String.fromCodePoint(Number(dec)))
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

/** Inner XML of one <p> with the x-bg (backing vocal) spans removed. */
function withoutBacking(inner) {
    let out = '', i = 0;
    const tagRe = /<(\/?)span\b([^>]*)>/g;
    let m, skipDepth = 0, last = 0;
    while ((m = tagRe.exec(inner))) {
        if (skipDepth === 0) out += inner.slice(last, m.index);
        if (m[1] === '/') { if (skipDepth > 0) skipDepth--; else out += m[0]; }
        else if (skipDepth > 0) skipDepth++;
        else if (/ttm:role\s*=\s*"x-bg"|role\s*=\s*"x-bg"/.test(m[2])) skipDepth = 1;
        else out += m[0];
        last = tagRe.lastIndex;
    }
    if (skipDepth === 0) out += inner.slice(last);
    return out;
}

/**
 * TTML -> [{ t, text, words: [{ t, d, text }] }] sorted by time.
 * Only the body's <p> lines are read; a line-timed <p> has no spans
 * and degrades to its plain text.
 */
function parseTtml(content) {
    const out = [];
    const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
    let m;
    while ((m = pRe.exec(String(content || ''))) && out.length < MAX_LINES) {
        const begin = /\bbegin\s*=\s*"([^"]*)"/.exec(m[1]);
        const start = begin ? msOfClock(begin[1]) : -1;
        if (start < 0) continue;
        const inner = withoutBacking(m[2]);
        const words = [];
        const spanRe = /<span\b([^>]*)>([\s\S]*?)<\/span>/g;
        let s;
        while ((s = spanRe.exec(inner))) {
            const b = /\bbegin\s*=\s*"([^"]*)"/.exec(s[1]);
            const e = /\bend\s*=\s*"([^"]*)"/.exec(s[1]);
            const text = decodeEntities(s[2].replace(/<[^>]*>/g, ''));
            if (!b || !text.trim()) continue;
            const t = msOfClock(b[1]), end = e ? msOfClock(e[1]) : -1;
            if (t < 0) continue;
            words.push({ t, d: end > t ? end - t : 0, text });
        }
        const text = lrc.clean(decodeEntities(inner.replace(/<[^>]*>/g, '')));
        if (!text) continue;
        out.push({ t: start, text, words });
    }
    out.sort((a, b) => a.t - b.t);
    return out;
}

class BiniLyrics {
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
            return lines.some(l => l.text) ? { status: 'synced', lines, source: v.source || 'bini', cached: true } : null;
        }
        if (this.now() - (Number(v.at) || 0) > NEGATIVE_MS) return null;
        return { status: v.status, lines: [], source: 'bini', cached: true };
    }
    _write(key, res) {
        if (!key) return;
        try {
            if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, 0o700);
            const tmp = this._file(key) + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify({ v: 1, at: this.now(), status: res.status,
                source: res.source || 'bini', lines: res.lines || [] }), { mode: 0o600 });
            fs.renameSync(tmp, this._file(key));
            this._prune();
        } catch (e) { this.log.warn('bini lyrics cache: ' + (e.code || e.message)); }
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
            const e = new Error('Bini lyrics budget exceeded');
            e.code = 'BINI_BUDGET';
            return Promise.reject(e);
        }
        o.headers = Object.assign({}, HEADERS, o.headers || {});
        o.timeoutMs = Math.max(1000, Math.min(9000, remaining));
        return this.http.request(o);
    }
    _search(track, artist, deadline) {
        const fields = { track: toSimplified(plainTitle(track.title || '')),
            artist: toSimplified(artist) };
        const seconds = Math.round((Number(track.durationMs) || 0) / 1000);
        if (seconds > 0) fields.duration = seconds;
        if (track.album) fields.album = toSimplified(track.album);
        return this._request({ method: 'GET', host: HOST, path: '/api/v1?' + query(fields) }, deadline)
            .then(res => {
                if (res.status !== 200) {
                    const e = new Error('Bini search HTTP ' + res.status);
                    e.code = 'HTTP'; e.status = res.status;
                    throw e;
                }
                const json = parseJson(res.body);
                const list = json && json.results;
                return (Array.isArray(list) ? list : []).map(candidateOf).filter(Boolean);
            });
    }
    _candidateLyrics(candidates, index, deadline) {
        if (index >= candidates.length || index >= 3) return Promise.resolve(null);
        const candidate = candidates[index];
        return this._request({ method: 'GET', host: HOST, path: candidate.ttmlPath }, deadline)
            .then(res => {
                const lines = res.status === 200 ? parseTtml(res.body) : [];
                if (lines.some(l => l.text))
                    return { status: 'synced', lines,
                        source: candidate.timing === 'word' ? 'bini-word' : 'bini-line' };
                return this._candidateLyrics(candidates, index + 1, deadline);
            });
    }
    _fetch(track) {
        const deadline = this.now() + this.budgetMs;
        // The search is exact about the artist string: a Traditional
        // or comma-joined credit finds nothing, so each alias is
        // searched Simplified on its own (银临, not 銀臨, Aki阿杰).
        const artists = [];
        artistAliases(track.artist).forEach(a => {
            String(a).split(/[,，、\/／&＆]/).forEach(part => {
                part = part.trim();
                if (part && artists.indexOf(part) < 0) artists.push(part);
            });
        });
        const ownCut = OTHER_CUT.test(track.title || '');
        const attempt = index => {
            if (index >= artists.length || index >= 3)
                return Promise.resolve({ status: 'none', lines: [], source: 'bini' });
            return this._search(track, artists[index], deadline).then(candidates => {
                const usable = ownCut ? candidates
                    : candidates.filter(c => !OTHER_CUT.test(c.name + ' ' + c.album));
                const matched = matchSongs(usable, track);
                if (!matched.length) return attempt(index + 1);
                // Word timing first among matches that already passed
                // title+artist+length, as Vitrine's bestOf prefers.
                matched.sort((a, b) => (b.timing === 'word') - (a.timing === 'word'));
                return this._candidateLyrics(matched, 0, deadline).then(res =>
                    res || { status: 'none', lines: [], source: 'bini' });
            });
        };
        return attempt(0).catch(error => {
            if (error && error.code === 'BINI_BUDGET') return { status: 'none', lines: [], source: 'bini' };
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

module.exports = { BiniLyrics, candidateOf, parseTtml, msOfClock, HOST, CACHE_MAX };
