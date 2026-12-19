'use strict';

// Box art for the library: data/covers/<console>/<rom file>.png. Pictures come from the phone
// (Games panel → Get covers) or, when the car is online, straight from libretro-thumbnails.
// The renderer decodes the PNG itself (X_PNG), so only the file and its size live here.
const fs = require('fs');
const path = require('path');
const https = require('https');
const M = require('./covers_match');

const MAX_COVER = 2 * 1024 * 1024, MAX_SIDE = 1024;
const RETRY_MS = 7 * 24 * 3600 * 1000, OFFLINE_MS = 5 * 60 * 1000, INDEX_MS = 30 * 24 * 3600 * 1000;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Width and height of a PNG the renderer can decode (not interlaced, 1..1024 a side), else null. */
function pngSize(b) {
    if (!Buffer.isBuffer(b) || b.length < 33 || !b.slice(0, 8).equals(PNG) || b.toString('ascii', 12, 16) !== 'IHDR') return null;
    const w = b.readUInt32BE(16), h = b.readUInt32BE(20), interlace = b[28];
    if (w < 1 || h < 1 || w > MAX_SIDE || h > MAX_SIDE || interlace !== 0) return null;
    return {w, h};
}

function safe(name) { return String(name).replace(/[^A-Za-z0-9 ._()\-\[\],!+'&]/g, '_').slice(0, 180); }

/** GET with redirects, a size cap and a timeout; resolves {status, body}. */
function get(url, limit, redirects) {
    return new Promise((resolve, reject) => {
        // Node 8 (MGU) has no https.get(url, options, cb): the options object would be taken as the callback.
        const options = Object.assign(require('url').parse(url), {headers: {'User-Agent': 'MGU-GameStation', Accept: '*/*'}, timeout: 15000});
        const req = https.get(options, res => {
            if ([301, 302, 307, 308].indexOf(res.statusCode) >= 0 && res.headers.location && (redirects || 0) < 3) {
                res.resume();
                return resolve(get(res.headers.location, limit, (redirects || 0) + 1));
            }
            const parts = [];
            let size = 0;
            res.on('data', d => {
                size += d.length;
                if (size > limit) { req.destroy(); reject(new Error('response too large')); return; }
                parts.push(d);
            });
            res.on('end', () => resolve({status: res.statusCode, body: Buffer.concat(parts)}));
            res.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
    });
}

class Covers {
    constructor(dir, log, opts) {
        this.dir = path.join(dir, 'covers');
        this.log = log;
        this.get = (opts && opts.get) || get;
        this.queue = [];
        this.busy = false;
        this.offlineUntil = 0;
        this.failed = this.readJson('failed.json') || {};
        this.indexes = {};
        this.sizes = new Map();
        this.version = 0;         // bumped whenever a cover is added or removed
        this.downloaded = 0;
    }
    readJson(name) {
        try { return JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')); } catch (_) { return null; }
    }
    writeJson(name, value) {
        try { this.mkdir(this.dir); fs.writeFileSync(path.join(this.dir, name), JSON.stringify(value)); }
        catch (e) { this.log.warn('[GameStation] covers: ' + e.message); }
    }
    mkdir(dir) { try { fs.mkdirSync(dir, 0o700); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
    file(kind, name) { return path.join(this.dir, kind, safe(name) + '.png'); }
    repos(kind, name) { return /\.gbc$/i.test(name) ? M.COVER_REPOS.gbc : M.COVER_REPOS[kind] || []; }

    /** {file, w, h} of a saved cover, or null. */
    info(kind, name) {
        const file = this.file(kind, name), key = kind + '/' + name;
        let st;
        try { st = fs.statSync(file); } catch (_) { this.sizes.delete(key); return null; }
        const known = this.sizes.get(key);
        if (known && known.mtime === st.mtimeMs) return known;
        try {
            const head = Buffer.alloc(33), fd = fs.openSync(file, 'r');
            fs.readSync(fd, head, 0, 33, 0);
            fs.closeSync(fd);
            const size = pngSize(head);
            if (!size) return null;
            const out = {file, w: size.w, h: size.h, mtime: st.mtimeMs};
            this.sizes.set(key, out);
            return out;
        } catch (_) { return null; }
    }

    /** Store a PNG for a game (phone upload or download). Throws on a file the renderer cannot show. */
    save(kind, name, bytes) {
        if (!M.COVER_REPOS[kind] && kind !== 'chip8') throw new Error('No covers for this console');
        if (bytes.length > MAX_COVER || !pngSize(bytes)) throw new Error('Use a PNG up to 1024 x 1024 pixels (not interlaced, max 2 MiB)');
        this.mkdir(this.dir);
        this.mkdir(path.join(this.dir, kind));
        const file = this.file(kind, name), tmp = file + '.part';
        fs.writeFileSync(tmp, bytes, {mode: 0o600});
        fs.renameSync(tmp, file);
        delete this.failed[kind + '/' + name];
        this.version++;
    }
    remove(kind, name) {
        try { fs.unlinkSync(this.file(kind, name)); this.version++; } catch (_) { /* none */ }
    }

    /** Games without a cover and not given up on recently: [{kind, name, repos}]. */
    missing(games) {
        const now = Date.now();
        return games.filter(g => M.COVER_REPOS[g.kind] && !this.info(g.kind, g.name) &&
            !(this.failed[g.kind + '/' + g.name] > now - RETRY_MS))
            .map(g => ({kind: g.kind, name: g.name, repos: this.repos(g.kind, g.name)}));
    }

    /** Queue background downloads (car online). Returns how many were queued. */
    request(games) {
        if (Date.now() < this.offlineUntil) return 0;
        const queued = new Set(this.queue.map(g => g.kind + '/' + g.name));
        const add = this.missing(games).filter(g => !queued.has(g.kind + '/' + g.name));
        this.queue.push.apply(this.queue, add);
        this.pump();
        return add.length;
    }
    pump() {
        if (this.busy || !this.queue.length) return;
        if (Date.now() < this.offlineUntil) { this.queue.length = 0; return; }
        this.busy = true;
        const g = this.queue.shift();
        this.download(g).then(ok => {
            if (!ok) { this.failed[g.kind + '/' + g.name] = Date.now(); this.writeJson('failed.json', this.failed); }
        }, e => {
            // No network (or GitHub unreachable): stop for a while, try again later.
            this.offlineUntil = Date.now() + OFFLINE_MS;
            this.queue.length = 0;
            this.log.info('[GameStation] covers offline: ' + e.message);
        }).then(() => { this.busy = false; this.pump(); });
    }
    async download(g) {
        for (const repo of g.repos) {
            const exact = await this.get(M.coverUrl(repo, M.coverStem(g.name)), MAX_COVER);
            if (exact.status === 200 && pngSize(exact.body)) { this.save(g.kind, g.name, exact.body); this.downloaded++; return true; }
            const names = await this.index(repo);
            const title = M.coverBest(names, g.name);
            if (!title) continue;
            const hit = await this.get(M.coverUrl(repo, title), MAX_COVER);
            if (hit.status === 200 && pngSize(hit.body)) { this.save(g.kind, g.name, hit.body); this.downloaded++; return true; }
        }
        return false;
    }
    async index(repo) {
        if (this.indexes[repo]) return this.indexes[repo];
        const cached = this.readJson('index-' + repo + '.json');
        if (cached && cached.at > Date.now() - INDEX_MS && Array.isArray(cached.names)) return (this.indexes[repo] = cached.names);
        const res = await this.get(M.coverIndexUrl(repo), 32 * 1024 * 1024);
        if (res.status !== 200) return [];
        let names = [];
        try { names = M.coverIndex(JSON.parse(res.body.toString('utf8'))); } catch (_) { return []; }
        this.writeJson('index-' + repo + '.json', {at: Date.now(), names});
        return (this.indexes[repo] = names);
    }
}

module.exports = {Covers, pngSize, get};
