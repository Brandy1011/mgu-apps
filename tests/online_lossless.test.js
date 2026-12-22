'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { verifyFlacHead, fits, matchKey, Sources } = require('../apps/online_lossless/sources');
const { publicIpv4 } = require('../apps/online_lossless/uplink');
const { Companion, privateAddress } = require('../apps/online_lossless/companion');
const { playlistId, parseEmbed } = require('../apps/online_lossless/spotify');

// FLAC head: 16bit/44.1kHz, 173 s
function flacHead(bits, rate, seconds) {
    const b = Buffer.alloc(64);
    b.write('fLaC', 0, 'ascii');
    b[18] = rate >> 12; b[19] = (rate >> 4) & 0xff; b[20] = ((rate & 0xf) << 4) | ((bits - 1) >> 4);
    const samples = Math.round(rate * seconds);
    b[21] = (((bits - 1) & 0xf) << 4) | Math.floor(samples / 4294967296);
    b.writeUInt32BE(samples >>> 0, 22);
    return b;
}
assert.ok(verifyFlacHead(flacHead(16, 44100, 173), 28000000, 173));
assert.ok(verifyFlacHead(flacHead(24, 96000, 173), 49000000, 173));
assert.strictEqual(verifyFlacHead(flacHead(16, 44100, 11), 28000000, 173), null, 'preview duration rejected');
assert.strictEqual(verifyFlacHead(Buffer.from('ID3' + 'x'.repeat(61)), 28000000, 173), null, 'MP3 rejected');
assert.strictEqual(verifyFlacHead(flacHead(16, 44100, 173), 500000, 173), null, 'too small rejected');

// matching: cover/live rejected, same song accepted
assert.ok(fits({ title: '红昭愿', artist: '音阙诗听', duration: 173 }, '红昭愿', '音阙诗听', 173));
assert.ok(!fits({ title: '红昭愿 (Live)', artist: '音阙诗听', duration: 173 }, '红昭愿', '音阙诗听', 173));
assert.ok(!fits({ title: '红昭愿', artist: '刘初寻', duration: 173 }, '红昭愿', '音阙诗听', 173));
assert.strictEqual(matchKey('红 昭愿!'), '红昭愿');

// uplink address guard
assert.ok(publicIpv4('8.8.8.8'));
assert.ok(!publicIpv4('192.168.1.1'));
assert.ok(!publicIpv4('172.16.222.1'));
assert.ok(!publicIpv4('127.0.0.1'));

// Spotify web playlist link + embed parsing
assert.strictEqual(playlistId('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc'), '37i9dQZF1DXcBWIGoYBM5M');
assert.strictEqual(playlistId('https://open.spotify.com/intl-zh/playlist/37i9dQZF1DXcBWIGoYBM5M'), '37i9dQZF1DXcBWIGoYBM5M');
assert.strictEqual(playlistId('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'), '37i9dQZF1DXcBWIGoYBM5M');
assert.strictEqual(playlistId('https://open.spotify.com/track/37i9dQZF1DXcBWIGoYBM5M'), null);
const embed = '<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({props:{pageProps:{state:{data:{entity:{id:'x',title:'古风',trackList:[{title:'牵丝戏',subtitle:'银临,\u00a0Aki阿杰',duration:245000,entityType:'track'}]}}}}}}) + '</script>';
const parsed = parseEmbed(embed);
assert.strictEqual(parsed.name, '古风');
assert.strictEqual(parsed.tracks[0].artist, '银临, Aki阿杰');
assert.strictEqual(parsed.tracks[0].duration, 245);
assert.strictEqual(parseEmbed('<html></html>'), null);

// companion pairing + search/play wiring
assert.ok(privateAddress('172.16.222.5'));
assert.ok(!privateAddress('8.8.8.8'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lossless-test-'));
let played = -1;
const companion = new Companion({
    search: async q => [{ title: q, artist: '歌手', duration: 173, source: '酷狗' }],
    play: i => { played = i; },
    control: () => {},
    now: () => null,
    spotify: () => ({ name: '古风', tracks: [{ title: '牵丝戏', artist: '银临', duration: 245 }] }),
    spotifySync: async () => ({ name: '古风', tracks: [{ title: '牵丝戏', artist: '银临', duration: 245 }] }),
    spotifyPlay: async i => { played = 100 + i; },
    spotifyQueue: () => {},
}, console);
companion.start();
const http = require('http');
function req(method, p, body) {
    return new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port: companion.port, path: p, method,
            headers: { 'Content-Type': 'application/json' } }, res => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, data }));
        });
        r.on('error', reject);
        if (body) r.write(JSON.stringify(body));
        r.end();
    });
}
(async () => {
    // Kugou register: endpoint returns RAW AES ciphertext (not base64) and
    // often status:1/data:[] with no dfid. Raw bytes must decrypt and the
    // empty answer must be retried, not die as 0606508A block-length error.
    const kgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lossless-kg-'));
    fs.writeFileSync(path.join(kgDir, 'kugou-id.json'),
        JSON.stringify({ guid: '11111111-2222-4333-8444-555555555555', dfid: '' }));
    const realRandomBytes = crypto.randomBytes;
    crypto.randomBytes = n => n === 3 ? Buffer.from([0xab, 0xcd, 0xef]) : realRandomBytes(n);
    try {
        const keyHash = crypto.createHash('md5').update('abcdef', 'utf8').digest('hex');
        const enc = plain => {
            const c = crypto.createCipheriv('aes-128-cbc',
                Buffer.from(keyHash.slice(0, 16), 'ascii'),
                Buffer.from(keyHash.slice(16, 32), 'ascii'));
            return Buffer.concat([c.update(plain, 'utf8'), c.final()]);
        };
        const replies = [enc('{"status":1,"error_code":0,"data":[]}'),
            enc('{"status":1,"error_code":0,"data":{"dfid":"test-dfid-123"}}')];
        let calls = 0;
        const stubUp = { request: async () => ({ status: 200, headers: {}, body: replies[calls++] }) };
        const sources = new Sources(stubUp, kgDir, console);
        assert.strictEqual(await sources.kugou.register(), 'test-dfid-123');
        assert.strictEqual(calls, 2, 'empty register answer retried');
    } finally {
        crypto.randomBytes = realRandomBytes;
        fs.unlinkSync(path.join(kgDir, 'kugou-id.json'));
        fs.rmdirSync(kgDir);
    }
    await new Promise(r => setTimeout(r, 200));
    const health = await req('GET', '/.mgu-lossless-health');
    assert.strictEqual(health.status, 200);
    const noToken = await req('GET', '/now');
    assert.strictEqual(noToken.status, 403);
    const found = await req('POST', '/search?t=' + companion.token, { q: '红昭愿' });
    assert.strictEqual(found.status, 200);
    assert.ok(JSON.parse(found.data).results[0].title === '红昭愿');
    const play = await req('POST', '/play?t=' + companion.token, { index: 0 });
    assert.strictEqual(play.status, 200);
    assert.strictEqual(played, 0);
    const sp = await req('POST', '/spotify/sync?t=' + companion.token, { url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' });
    assert.strictEqual(sp.status, 200);
    assert.strictEqual(JSON.parse(sp.data).tracks[0].title, '牵丝戏');
    const spp = await req('POST', '/spotify/play?t=' + companion.token, { index: 0 });
    assert.strictEqual(spp.status, 200);
    assert.strictEqual(played, 100);
    companion.stop();
    fs.rmdirSync(dir);
    console.log('online_lossless tests passed');
})().catch(e => { console.error(e); process.exit(1); });
