'use strict';

// Box art: libretro-thumbnails name matching, the car-side downloader, the phone upload route,
// and the PNG pictures drawn on the Games page.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const {EventEmitter} = require('events');
const M = require('../apps/mgu_gamestation/covers_match');
const {Covers, pngSize} = require('../apps/mgu_gamestation/covers');
const {ControllerServer} = require('../apps/mgu_gamestation/controller_server');

/** A w x h RGB PNG (not interlaced). */
function png(w, h, interlace) {
    const crcTable = Array.from({length: 256}, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = b => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (type, data) => { const t = Buffer.concat([Buffer.from(type, 'ascii'), data]), out = Buffer.alloc(8 + data.length + 4);
        out.writeUInt32BE(data.length, 0); t.copy(out, 4); out.writeUInt32BE(crc(t), 8 + data.length); return out; };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[12] = interlace ? 1 : 0;
    const raw = Buffer.alloc((w * 3 + 1) * h, 0x7f);
    for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

async function main() {
    // Matching against No-Intro / Redump thumbnail names.
    const names = ['Super Mario World (USA)', 'Super Mario World (Europe) (Rev 1)', 'Legend of Zelda, The - A Link to the Past (USA)',
        'Pokemon - FireRed Version (USA, Europe)', 'Pokemon - FireRed Version (USA) (Beta)', 'Tom Clancy_s Rainbow Six (USA)'];
    assert.strictEqual(M.coverBest(names, 'Super Mario World (USA).sfc'), 'Super Mario World (USA)', 'exact name');
    assert.strictEqual(M.coverBest(names, 'Super Mario World (Europe).sfc'), 'Super Mario World (Europe) (Rev 1)', 'same region preferred');
    assert.strictEqual(M.coverBest(names, 'super mario world.smc'), 'Super Mario World (USA)', 'plain name, USA first');
    assert.strictEqual(M.coverBest(names, 'The Legend of Zelda - A Link to the Past.sfc'), 'Legend of Zelda, The - A Link to the Past (USA)');
    assert.strictEqual(M.coverBest(names, 'Pokemon - FireRed Version (USA).gba'), 'Pokemon - FireRed Version (USA, Europe)', 'no beta');
    assert.strictEqual(M.coverBest(names, "Tom Clancy's Rainbow Six (USA).z64"), 'Tom Clancy_s Rainbow Six (USA)', 'punctuation ignored');
    assert.strictEqual(M.coverBest(names, 'Super Metroid (USA).sfc'), null, 'other title');
    assert.strictEqual(M.coverFileName('Tom Clancy\'s: Rainbow Six?'), "Tom Clancy's_ Rainbow Six_");
    assert.strictEqual(M.coverUrl('Sony_-_PlayStation', 'Crash Bandicoot (USA)'),
        'https://raw.githubusercontent.com/libretro-thumbnails/Sony_-_PlayStation/master/Named_Boxarts/Crash%20Bandicoot%20(USA).png');
    assert.deepStrictEqual(M.coverIndex({tree: [{path: 'Named_Boxarts/A (USA).png'}, {path: 'Named_Snaps/A (USA).png'}, {path: 'README.md'}]}), ['A (USA)']);
    assert.deepStrictEqual(M.COVER_REPOS.gb, ['Nintendo_-_Game_Boy', 'Nintendo_-_Game_Boy_Color']);
    // PNG checks: what the renderer decodes (1..1024 a side, not interlaced).
    assert.deepStrictEqual(pngSize(png(200, 300)), {w: 200, h: 300});
    assert.strictEqual(pngSize(png(1200, 300)), null);
    assert.strictEqual(pngSize(png(20, 30, true)), null);
    assert.strictEqual(pngSize(Buffer.from('GIF89a')), null);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-covers-'));
    try {
        // Downloader: exact file, else the repository index; misses remembered; offline stops the queue.
        const calls = [], art = png(256, 180);
        const covers = new Covers(dir, {info() {}, warn() {}}, {get: url => {
            calls.push(url);
            if (url.indexOf('api.github.com') >= 0) return Promise.resolve({status: 200, body: Buffer.from(JSON.stringify(
                {tree: [{path: 'Named_Boxarts/Super Mario World (USA).png'}]}))});
            if (/Super%20Mario%20World%20\(USA\)\.png$/.test(url)) return Promise.resolve({status: 200, body: art});
            return Promise.resolve({status: 404, body: Buffer.alloc(0)});
        }});
        covers.request([{kind: 'snes', name: 'Super Mario World.sfc'}, {kind: 'snes', name: 'Unknown Game.sfc'}]);
        for (let i = 0; i < 100 && (covers.busy || covers.queue.length); i++) await new Promise(r => setTimeout(r, 5));
        assert.deepStrictEqual(covers.info('snes', 'Super Mario World.sfc') && [covers.info('snes', 'Super Mario World.sfc').w, covers.info('snes', 'Super Mario World.sfc').h], [256, 180]);
        assert.strictEqual(calls.filter(u => u.indexOf('api.github.com') >= 0).length, 1, 'one index per repository');
        assert.deepStrictEqual(covers.missing([{kind: 'snes', name: 'Unknown Game.sfc'}]), [], 'a miss is not retried for a week');
        assert.ok(fs.existsSync(path.join(dir, 'covers', 'index-Nintendo_-_Super_Nintendo_Entertainment_System.json')), 'index cached');
        const offline = new Covers(dir, {info() {}, warn() {}}, {get: () => Promise.reject(new Error('ENOTFOUND'))});
        offline.request([{kind: 'nes', name: 'A.nes'}, {kind: 'nes', name: 'B.nes'}]);
        for (let i = 0; i < 100 && offline.busy; i++) await new Promise(r => setTimeout(r, 5));
        assert.ok(offline.offlineUntil > Date.now() && !offline.queue.length, 'offline: queue dropped, retried later');
        assert.strictEqual(offline.request([{kind: 'nes', name: 'C.nes'}]), 0);
        assert.throws(() => covers.save('nes', 'A.nes', png(2000, 10)), /1024/);

        // Phone route: GET /covers lists missing art, POST /cover stores a PNG for a game on the car.
        fs.mkdirSync(path.join(dir, 'roms', 'gba'), {recursive: true});
        const gba = Buffer.alloc(0x200); gba[0xb2] = 0x96;
        fs.writeFileSync(path.join(dir, 'roms', 'gba', 'Pokemon FireRed.gba'), gba);
        let told = null;
        const server = new ControllerServer(dir, {covers, cover: (k, n) => { told = k + '/' + n; }, address: () => '172.16.222.1'}, {info() {}, warn() {}});
        const response = () => Object.assign(new EventEmitter(), {status: null, body: null, setHeader() {},
            writeHead(n) { this.status = n; }, end(b) { this.body = b; }});
        const list = response();
        server.request({socket: {remoteAddress: '192.168.2.5'}, url: '/covers?t=' + server.token, method: 'GET', headers: {}}, list);
        assert.strictEqual(list.status, 200);
        const missing = JSON.parse(list.body).missing;
        assert.ok(missing.some(g => g.kind === 'gba' && g.name === 'Pokemon FireRed.gba' && g.repos[0] === 'Nintendo_-_Game_Boy_Advance'));
        const req = new EventEmitter();
        Object.assign(req, {socket: {remoteAddress: '192.168.2.5'}, method: 'POST', headers: {},
            url: '/cover?t=' + server.token + '&platform=gba&name=' + encodeURIComponent('Pokemon FireRed.gba'), destroy() {}});
        const saved = response();
        server.request(req, saved);
        req.emit('data', png(320, 320)); req.emit('end');
        assert.strictEqual(saved.status, 201, String(saved.body));
        assert.strictEqual(told, 'gba/Pokemon FireRed.gba');
        assert.deepStrictEqual([covers.info('gba', 'Pokemon FireRed.gba').w, covers.info('gba', 'Pokemon FireRed.gba').h], [320, 320]);
        const bad = new EventEmitter();
        Object.assign(bad, {socket: {remoteAddress: '192.168.2.5'}, method: 'POST', headers: {}, destroy() {},
            url: '/cover?t=' + server.token + '&platform=gba&name=Nope.gba'});
        const nope = response();
        server.request(bad, nope);
        assert.strictEqual(nope.status, 404, 'only games on the car');
        console.log('ok: box art matching, downloader (index, misses, offline), phone cover route, PNG checks');
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
}

// Node 8 on the MGU: https.get(options, cb) only. 0.16.3 called https.get(url, options, cb), which Node 8
// rejects with '"listener" argument must be a function' (covers offline on a G20).
async function checkNode8Get() {
    const https = require('https'), original = https.get;
    const {get} = require('../apps/mgu_gamestation/covers');
    let seen = null;
    https.get = function (options, cb) {
        if (arguments.length !== 2 || typeof options !== 'object' || typeof cb !== 'function')
            throw new TypeError('"listener" argument must be a function');
        seen = options;
        const req = new EventEmitter(), res = new EventEmitter();
        req.destroy = () => {};
        res.statusCode = 200; res.headers = {}; res.resume = () => {};
        setImmediate(() => { cb(res); res.emit('data', Buffer.from('ok')); res.emit('end'); });
        return req;
    };
    try {
        const r = await get('https://raw.githubusercontent.com/x/y/z.png?a=1', 1024);
        assert.strictEqual(r.status, 200); assert.strictEqual(String(r.body), 'ok');
        assert.strictEqual(seen.hostname, 'raw.githubusercontent.com');
        assert.strictEqual(seen.path, '/x/y/z.png?a=1');
        assert.strictEqual(seen.headers['User-Agent'], 'MGU-GameStation');
    } finally { https.get = original; }
    console.log('ok: cover download uses the Node 8 https.get(options, cb) form');
}

if (require.main === module) main().then(checkNode8Get).catch(e => { console.error(e); process.exit(1); });
module.exports = {png};
