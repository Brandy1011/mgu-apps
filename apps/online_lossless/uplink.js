'use strict';
/*
 * Internet for this app through the MGU Store uplink ("mguInternet": true),
 * same lease/DNS approach as cluster_lyrics/uplink_http.js and Video Hub.
 * The head unit resolver does not resolve public names, so hosts are resolved
 * against the DNS servers of this app's own uplink lease (phone hotspot).
 * Only public IPv4 addresses on ports 80/443 are reached; TLS certificates
 * are always verified against the host name. Kugou search is plain HTTP,
 * hence port 80. FLAC CDN hosts vary per source, so downloads may go to any
 * public host, but never to vehicle/LAN addresses.
 */
const dns = require('dns');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const urlLib = require('url');

const SYSTEM_LEASE = '/run/mgu-uplink/lease.json';
const DNS_TTL_MS = 5 * 60 * 1000;
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 ' +
    '(KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}
function validDns(lease) {
    return lease && Array.isArray(lease.dns) ?
        lease.dns.filter(ip => typeof ip === 'string' && net.isIP(ip) !== 0).slice(0, 4) : [];
}
function publicIpv4(ip) {
    if (net.isIP(ip) !== 4) return false;
    const n = ip.split('.').map(Number), a = n[0], b = n[1], c = n[2];
    if (a === 0 || a === 10 || a === 127 || a >= 224 || a < 3) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) return false;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a === 160 && (b === 46 || b === 48 || b === 50)) return false; // BMW in-vehicle VLAN routes
    return true;
}
function fail(code, message) { const e = new Error(message); e.code = code; return e; }

/** Cancellation handle for one download: cancel() aborts in-flight requests. */
function createController() {
    const controller = { cancelled: false, aborters: [] };
    controller.cancel = () => {
        if (controller.cancelled) return;
        controller.cancelled = true;
        controller.aborters.slice().forEach(fn => { try { fn(); } catch (_) {} });
        controller.aborters.length = 0;
    };
    return controller;
}
function throwIfCancelled(controller) {
    if (controller && controller.cancelled) throw fail('CANCELLED', '已取消');
}

class Uplink {
    constructor(dataDir, log, options) {
        options = options || {};
        this.log = log || console;
        this.appLeasePath = path.join(dataDir, 'uplink.json');
        this.systemLeasePath = options.systemLease || SYSTEM_LEASE;
        this.readLease = options.readLease || readJson;
        this.resolve4 = options.resolve4 || null;
        this.cache = new Map();
        this.lastError = '';
    }
    ownLease() {
        const lease = this.readLease(this.appLeasePath);
        return lease && typeof lease.ip === 'string' && net.isIP(lease.ip) && validDns(lease).length ? lease : null;
    }
    status() {
        // Called on every 4 fps frame tick; lease files are sync-read +
        // parsed, so cache the answer briefly instead of doing disk IO
        // 8x a second while music plays.
        if (this._statusAt && Date.now() - this._statusAt < 2000)
            return this._statusText;
        this._statusAt = Date.now();
        if (this.ownLease()) return this._statusText = '已联网';
        const system = this.readLease(this.systemLeasePath);
        return this._statusText = system && system.ip ?
            '商店已联网，本应用未路由' : '未联网（连手机热点）';
    }
    _resolve(host, servers, done) {
        if (this.resolve4) return this.resolve4(host, servers, done);
        const resolver = new dns.Resolver();
        resolver.setServers(servers);
        resolver.resolve4(host, (error, list) => done(error, list && list[0]));
    }
    _address(host, lease) {
        const hit = this.cache.get(host);
        if (hit && Date.now() - hit.at < DNS_TTL_MS) return Promise.resolve(hit.address);
        return new Promise((resolve, reject) => {
            let done = false;
            const timer = setTimeout(() => { if (!done) { done = true; reject(fail('DNS', 'DNS 超时')); } }, 9000);
            try {
                this._resolve(host, validDns(lease), (error, address) => {
                    if (done) return;
                    done = true; clearTimeout(timer);
                    if (error || !publicIpv4(address)) return reject(fail('DNS', 'DNS 解析失败'));
                    this.cache.set(host, { address, at: Date.now() });
                    resolve(address);
                });
            } catch (_) { if (!done) { done = true; clearTimeout(timer); reject(fail('DNS', 'DNS 解析失败')); } }
        });
    }
    /**
     * One HTTP(S) request to a public host. opts: { method, headers, body,
     * timeoutMs, maxBody, streamTo (fs.WriteStream), onProgress(got,total) }.
     * Follows up to 5 redirects. Resolves { status, headers, body(Buffer|null),
     * bytes } — body is null when streamed to a file.
     */
    async request(url, opts, redirects) {
        opts = opts || {};
        throwIfCancelled(opts.controller);
        redirects = redirects || 0;
        let u;
        u = urlLib.parse(String(url || '')); // global URL is Node 10+, car is Node 8
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw fail('BAD_URL', '地址无效');
        const host = String(u.hostname || '').toLowerCase();
        const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
        if (port !== 80 && port !== 443) throw fail('BAD_URL', '端口不允许');
        if (!/^[a-z0-9.-]+$/.test(host) || net.isIP(host)) throw fail('BAD_URL', '地址无效');
        const lease = this.ownLease();
        if (!lease) throw fail('NO_UPLINK', this.status());
        const address = await this._address(host, lease);
        throwIfCancelled(opts.controller);
        const headers = Object.assign({ 'User-Agent': UA, Accept: '*/*' }, opts.headers || {},
            { Host: host, Connection: 'close' });
        const body = opts.body === undefined || opts.body === null ? null :
            (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(String(opts.body), 'utf8'));
        if (body) headers['Content-Length'] = body.length;
        const lib = u.protocol === 'https:' ? https : http;
        const result = await new Promise((resolve, reject) => {
            let settled = false, size = 0;
            const chunks = [];
            let aborter = null;
            const finish = (error, value) => {
                if (settled) return;
                settled = true;
                if (aborter && opts.controller) {
                    const i = opts.controller.aborters.indexOf(aborter);
                    if (i >= 0) opts.controller.aborters.splice(i, 1);
                }
                error ? reject(error) : resolve(value);
            };
            const req = lib.request({ host: address, port, servername: host, agent: false,
                method: opts.method || 'GET', path: (u.pathname || '/') + (u.search || ''), headers,
                rejectUnauthorized: true }, res => {
                const total = Number(res.headers['content-length']) || 0;
                const isRedirect = [301, 302, 303, 307, 308].indexOf(res.statusCode) >= 0 &&
                    res.headers.location;
                res.on('data', part => {
                    if (isRedirect) return; // redirect body is not file content
                    size += part.length;
                    if (opts.maxBody && size > opts.maxBody) { req.destroy(); return finish(fail('TOO_LARGE', '文件太大')); }
                    if (opts.streamTo) { if (!opts.streamTo.write(part)) { res.pause(); opts.streamTo.once('drain', () => res.resume()); } }
                    else chunks.push(part);
                    if (opts.onProgress) { try { opts.onProgress(size, total); } catch (_) {} }
                });
                res.on('end', () => {
                    if (!isRedirect && total > 0 && size < total)
                        return finish(fail('TRUNCATED', '下载不完整'));
                    finish(null, { status: res.statusCode, headers: res.headers,
                    body: opts.streamTo ? null : Buffer.concat(chunks), bytes: size });
                });
                res.on('error', e => finish(e));
            });
            if (opts.controller) {
                aborter = () => { try { req.destroy(); } catch (_) {} finish(fail('CANCELLED', '已取消')); };
                opts.controller.aborters.push(aborter);
                if (opts.controller.cancelled) aborter();
            }
            req.setTimeout(opts.timeoutMs || 25000, () => { req.destroy(); finish(fail('TIMEOUT', '请求超时')); });
            req.on('error', e => { this.cache.delete(host); finish(e); });
            if (body) req.write(body);
            req.end();
        }).catch(error => { this.lastError = String(error.code || error.message || error); throw error; });
        const loc = result.headers && result.headers.location;
        if (loc && [301, 302, 303, 307, 308].indexOf(result.status) >= 0 && redirects < 5) {
            const next = urlLib.resolve(url, loc);
            const keepBody = result.status === 307 || result.status === 308;
            return this.request(next, Object.assign({}, opts,
                keepBody ? {} : { method: 'GET', body: null }), redirects + 1);
        }
        this.lastError = '';
        return result;
    }
    /** JSON API call; returns parsed JSON or null (sources answer odd shapes). */
    async json(url, opts) {
        const r = await this.request(url, Object.assign({ maxBody: 2 * 1024 * 1024 }, opts || {}));
        try { return JSON.parse(r.body.toString('utf8')); } catch (_) { return null; }
    }
}

module.exports = { Uplink, publicIpv4, validDns, UA, createController };
