'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { verifyFlacHead, fits, matchKey } = require('../apps/online_lossless/sources');
const { publicIpv4 } = require('../apps/online_lossless/uplink');
const { Companion, privateAddress } = require('../apps/online_lossless/companion');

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
    companion.stop();
    fs.rmdirSync(dir);
    console.log('online_lossless tests passed');
})().catch(e => { console.error(e); process.exit(1); });
