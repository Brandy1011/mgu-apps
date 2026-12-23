'use strict';
/*
 * Phone companion for search input: the car screen has no Chinese keyboard,
 * so the phone (same hotspot Wi-Fi) opens this page by QR code, types the
 * keyword, and taps a result to play / queue it. Pattern follows Video Hub's
 * companion.js: random pairing token, private-network clients only, the
 * lossless-net helper opens the firewall port on wlan_bridge while we listen.
 */
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const URL = require('url').URL;
const PORT = 18880;

function privateAddress(addr) {
    addr = String(addr || '').replace(/^::ffff:/, '');
    if (addr === '127.0.0.1' || addr === '::1') return true;
    const p = addr.split('.').map(Number);
    if (p.length !== 4 || p.some(x => !Number.isInteger(x) || x < 0 || x > 255)) return false;
    return p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) ||
        (p[0] === 169 && p[1] === 254);
}
function address() {
    const candidates = [];
    try { Object.keys(os.networkInterfaces()).forEach(name =>
        (os.networkInterfaces()[name] || []).forEach(it => {
            if (!it.internal && it.family === 'IPv4' && privateAddress(it.address)) candidates.push(it.address);
        })); } catch (_) {}
    return candidates.find(x => x.indexOf('172.16.222.') === 0) || candidates[0] || null;
}
function reply(res, code, body, mime) {
    res.writeHead(code, { 'Content-Type': mime || 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'" });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

const PAGE = '<!doctype html><html lang="zh"><head><meta charset="utf-8">' +
'<meta name="viewport" content="width=device-width,initial-scale=1"><title>无损音乐</title>' +
'<style>body{font-family:-apple-system,sans-serif;margin:16px;background:#111;color:#eee}' +
'input{width:70%;padding:12px;font-size:17px;border-radius:10px;border:0}' +
'button{padding:12px 16px;font-size:17px;border-radius:10px;border:0;background:#1db954;color:#000}' +
'.row{padding:12px 4px;border-bottom:1px solid #333}.sub{color:#999;font-size:14px}' +
'.ctl{display:flex;gap:10px;margin:14px 0}.ctl button{flex:1;background:#333;color:#eee}</style></head><body>' +
'<h2>无损音乐 · 搜歌</h2>' +
'<input id="q" placeholder="歌名或歌手" enterkeyhint="search"> <button id="go">搜索</button>' +
'<h3>Spotify 网页版歌单</h3>'+
'<p class=sub>先在手机浏览器登录 <a href="https://open.spotify.com" target="_blank" style="color:#1db954">open.spotify.com</a>，打开歌单点分享复制链接，粘贴到下面同步。歌单需公开或链接分享，账号密码不进车机。</p>'+
'<input id="sp" placeholder="Spotify 歌单链接"> <button id="spsync">同步歌单</button>'+
'<div class="ctl"><button id="spall">整单加入队列</button></div><div id="splist"></div>'+
'<div id="fb"></div><div class="ctl"><button data-c="prev">上一曲</button><button data-c="play">播放/暂停</button>' +
'<button data-c="next">下一曲</button></div><div id="now" class="sub"></div><div id="list"></div>' +
'<script>var t=new URLSearchParams(location.search).get("t");' +
'function api(p,b){return fetch(p+"?t="+t,{method:b?"POST":"GET",headers:{"Content-Type":"application/json"},' +
'body:b?JSON.stringify(b):undefined}).then(function(r){return r.json().then(function(d){' +
'if(!r.ok||d.error)throw new Error(d.error||("HTTP "+r.status));return d})})}' +
'function esc(s){return String(s||"").replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",\'"\':"&quot;"}[c]})}' +
'function clock(s){s=Math.max(0,Math.round(s||0));return Math.floor(s/60)+":"+String(s%60).padStart(2,"0")}' +
'document.getElementById("go").onclick=search;' +
'document.getElementById("q").onkeydown=function(e){if(e.key==="Enter")search()};' +
'var searchSeq=0;' +
'function search(){var q=document.getElementById("q").value.trim();if(!q)return;' +
'var seq=++searchSeq;' +
'document.getElementById("list").innerHTML="<p class=sub>搜索中…</p>";' +
'api("/search",{q:q}).then(function(d){if(seq!==searchSeq)return;var h="";(d.results||[]).forEach(function(r,i){' +
'h+="<div class=row data-i="+i+"><div>"+esc(r.title)+"</div><div class=sub>"+esc(r.artist)+" · "+' +
'clock(r.duration)+" · "+esc(r.source)+"</div></div>"});' +
'document.getElementById("list").innerHTML=h||"<p class=sub>没有结果</p>";' +
'document.querySelectorAll("[data-i]").forEach(function(el){el.onclick=function(){' +
'document.getElementById("now").textContent="正在点歌…";' +
'api("/play",{index:Number(el.dataset.i)}).then(now).catch(function(e){' +
'document.getElementById("now").textContent="点歌失败："+e.message})}})}).catch(function(e){' +
'if(seq!==searchSeq)return;' +
'document.getElementById("list").innerHTML="<p class=sub>搜索失败："+esc(e.message)+"</p>"})}' +
'document.querySelectorAll("[data-c]").forEach(function(b){b.onclick=function(){api("/control",{cmd:b.dataset.c}).then(now)}});' +
'function now(){api("/now").then(function(d){document.getElementById("now").textContent=' +
'd.now?("正在播放："+d.now.title+" · "+d.now.artist):""}).catch(function(){})}' +
'function spshow(d){var h="<p class=sub>"+esc(d.name||"Spotify 歌单")+" · "+(d.tracks||[]).length+" 首，点一首用无损源播放</p>";'+
'(d.tracks||[]).forEach(function(r,i){h+="<div class=row data-sp="+i+"><div>"+esc(r.title)+"</div><div class=sub>"+esc(r.artist)+" · "+clock(r.duration)+"</div></div>"});'+
'document.getElementById("splist").innerHTML=h;'+
'document.querySelectorAll("[data-sp]").forEach(function(el){el.onclick=function(){api("/spotify/play",{index:Number(el.dataset.sp)}).then(now)}})}'+
'document.getElementById("spsync").onclick=function(){var v=document.getElementById("sp").value.trim();if(!v)return;'+
'document.getElementById("splist").innerHTML="<p class=sub>同步中…</p>";'+
'api("/spotify/sync",{url:v}).then(spshow).catch(function(){document.getElementById("splist").innerHTML="<p class=sub>同步失败，确认歌单已公开或链接分享</p>"})};'+
'document.getElementById("spall").onclick=function(){api("/spotify/queue",{}).then(now)};'+
'api("/spotify").then(function(d){if(d.tracks&&d.tracks.length)spshow(d)}).catch(function(){});'+
'now();setInterval(now,5000);</script></body></html>';

class Companion {
    /** events: { search(q)->Promise<results>, play(index), control(cmd), now()->obj|null } */
    constructor(events, log) {
        this.events = events || {}; this.log = log || console;
        this.token = crypto.randomBytes(18).toString('hex');
        this.host = null; this.hostAt = 0; this.port = PORT;
        this.http = null; this.listening = false; this.error = '';
    }
    currentHost() {
        if (Date.now() - this.hostAt >= 3000 || !this.hostAt) { this.host = address(); this.hostAt = Date.now(); }
        return this.host;
    }
    link() {
        const host = this.currentHost();
        return host ? 'http://' + host + ':' + this.port + '/?t=' + this.token : null;
    }
    authorized(given) {
        const a = Buffer.from(String(given || ''), 'utf8'), b = Buffer.from(this.token, 'utf8');
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    }
    start() {
        if (this.http) return;
        const server = this.http = http.createServer((req, res) => this.handle(req, res));
        server.on('error', e => {
            this.listening = false;
            this.error = e.code === 'EADDRINUSE' ? '端口被占用' : e.message;
            this.log.warn('[lossless] phone server: ' + e.message);
            if (this.http === server) this.http = null;
            try { server.close(); } catch (_) {}
        });
        server.listen(this.port, '0.0.0.0', () => {
            if (this.http === server) { this.listening = true; this.error = ''; }
        });
    }
    json(req, res, next) {
        let raw = '', over = false;
        req.on('data', b => {
            if (over) return;
            raw += b.toString('utf8');
            if (raw.length > 4096) { over = true; reply(res, 413, { error: '请求太大' }); req.destroy(); }
        });
        req.on('end', () => {
            if (over) return;
            let body;
            try { body = JSON.parse(raw); } catch (_) { body = null; }
            if (!body || typeof body !== 'object') return reply(res, 400, { error: '格式错误' });
            next(body);
        });
    }
    handle(req, res) {
        if (!privateAddress(req.socket.remoteAddress)) return reply(res, 403, { error: '仅限本地网络' });
        let u;
        try { u = new URL(req.url, 'http://localhost'); }
        catch (_) { return reply(res, 400, { error: '地址错误' }); }
        const remote = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
        if (u.pathname === '/.mgu-lossless-health' && req.method === 'GET' &&
            (remote === '127.0.0.1' || remote === '::1')) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
                'X-MGU-Lossless': '1' });
            return res.end('{"ok":true}');
        }
        if (!this.authorized(u.searchParams.get('t'))) return reply(res, 403, { error: '配对码错误' });
        if (u.pathname === '/' && req.method === 'GET') return reply(res, 200, PAGE, 'text/html; charset=utf-8');
        if (u.pathname === '/now' && req.method === 'GET')
            return reply(res, 200, { now: this.events.now ? this.events.now() : null });
        if (u.pathname === '/search' && req.method === 'POST') return this.json(req, res, body => {
            const q = String(body.q || '').trim().slice(0, 80);
            if (!q) return reply(res, 400, { error: '请输入歌名' });
            Promise.resolve(this.events.search(q)).then(results =>
                reply(res, 200, { results: results.map(r => ({ title: r.title, artist: r.artist,
                    duration: r.duration, source: r.source })) }),
                e => reply(res, 500, { error: String(e.message || e) }));
        });
        if (u.pathname === '/play' && req.method === 'POST') return this.json(req, res, body => {
            try { this.events.play(Number(body.index)); } catch (e) { return reply(res, 400, { error: e.message }); }
            return reply(res, 200, { ok: true });
        });
        if (u.pathname === '/control' && req.method === 'POST') return this.json(req, res, body => {
            try { this.events.control(String(body.cmd || '')); } catch (e) { return reply(res, 400, { error: e.message }); }
            return reply(res, 200, { ok: true });
        });
        if (u.pathname === '/spotify' && req.method === 'GET')
            return reply(res, 200, this.events.spotify ? this.events.spotify() : { tracks: [] });
        if (u.pathname === '/spotify/sync' && req.method === 'POST') return this.json(req, res, body => {
            Promise.resolve(this.events.spotifySync(String(body.url || ''))).then(
                d => reply(res, 200, d), e => reply(res, 500, { error: String(e.message || e) }));
        });
        if (u.pathname === '/spotify/play' && req.method === 'POST') return this.json(req, res, body => {
            Promise.resolve(this.events.spotifyPlay(Number(body.index))).then(
                () => reply(res, 200, { ok: true }), e => reply(res, 400, { error: String(e.message || e) }));
        });
        if (u.pathname === '/spotify/queue' && req.method === 'POST') return this.json(req, res, () => {
            try { this.events.spotifyQueue(); } catch (e) { return reply(res, 400, { error: e.message }); }
            return reply(res, 200, { ok: true });
        });
        return reply(res, 404, { error: '不存在' });
    }
    stop() { if (this.http) { try { this.http.close(); } catch (_) {} } this.http = null; this.listening = false; }
}

module.exports = { Companion, privateAddress, address, PORT };
