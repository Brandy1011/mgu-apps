'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { verifyFlacHead, verifyFlacFile, verifyLossyFile, fits, matchKey, Sources,
    parseContentRange, rangeMatches, crc8, crc16, createController } =
    require('../apps/online_lossless/sources');
const { saveIndexAtomic, evictToCap, loadCacheIndex } =
    require('../apps/online_lossless/cache');
const { publicIpv4 } = require('../apps/online_lossless/uplink');
const { Companion, privateAddress } = require('../apps/online_lossless/companion');
const { playlistId, parseEmbed } = require('../apps/online_lossless/spotify');
const coverLib = require('../apps/online_lossless/cover');
const { Player, stripCopy } = require('../apps/online_lossless/player');
const { thresholdBytes, bufferedSeconds, makeSnapshot, fallbackNeeded,
    MAX_REOPEN_FAILS, reopenBackoffMs, segmentErrorAction,
    reopenSeekPos, streamStatusText, downloadStatusText } =
    require('../apps/online_lossless/progressive');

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
// A complete FLAC frame (valid header CRC-8 + frame CRC-16) for tails.
function flacFrame(payloadLen) {
    const head = Buffer.from([0xff, 0xf8, 0x89, 0x18, 0x00]);
    const frame = Buffer.concat([head, Buffer.from([crc8(head, 0, head.length)]),
        Buffer.alloc(payloadLen || 2000, 0x42)]);
    const tail = Buffer.alloc(2);
    tail.writeUInt16BE(crc16(frame, 0, frame.length), 0);
    return Buffer.concat([frame, tail]);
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
    // cover: Kuwo pic.web text URL followed; FLAC/MP3 retag embeds
    // title/artist/album + picture, audio bytes untouched (cluster widget)
    const jpeg = Buffer.concat([Buffer.from([0xff,0xd8,0xff,0xe0,0,16]),
        Buffer.alloc(14), Buffer.from([0xff,0xc0,0,17,8,1,0x90,1,0x90,3]),
        Buffer.alloc(9), Buffer.alloc(3000, 7), Buffer.from([0xff,0xd9])]);
    assert.strictEqual(coverLib.imageKind(jpeg), 'image/jpeg');
    assert.deepStrictEqual(coverLib.imageSize(jpeg, 'image/jpeg'), { w: 400, h: 400 });
    assert.strictEqual(coverLib.imageKind(Buffer.from('RIFFxxxxWEBP')), null, 'webp rejected');
    const coverUp = { request: async url => ({ status: 200, headers: {},
        body: url.indexOf('pic.web') >= 0 ? Buffer.from('https://img.example/cover.jpg') : jpeg }) };
    const gotCover = await coverLib.fetchCover(coverUp,
        { cover: 'https://artistpicserver.kuwo.cn/pic.web?rid=1' }, console);
    assert.ok(gotCover && gotCover.mime === 'image/jpeg', 'kuwo text cover followed');
    const tagDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lossless-tag-'));
    const audio = Buffer.alloc(5000, 0x5a);
    const flacFile = path.join(tagDir, 't.flac');
    const streaminfo = Buffer.alloc(34);
    fs.writeFileSync(flacFile, Buffer.concat([Buffer.from('fLaC'),
        Buffer.from([0x80, 0, 0, 34]), streaminfo, audio]));
    await coverLib.retag(flacFile, { title: '江南', artist: '林俊杰', album: '第二天堂' }, gotCover);
    const tagged = fs.readFileSync(flacFile);
    assert.ok(tagged.slice(tagged.length - audio.length).equals(audio), 'flac audio untouched');
    const head = coverLib.readFlacHead(flacFile);
    assert.deepStrictEqual(head.blocks.map(b => b.type), [0, 4, 6], 'comment+picture blocks');
    assert.ok(head.blocks[1].body.toString('utf8').indexOf('TITLE=江南') >= 0);
    assert.ok(head.blocks[2].body.indexOf(jpeg) >= 0, 'picture embedded');
    const mp3File = path.join(tagDir, 't.mp3');
    fs.writeFileSync(mp3File, Buffer.concat([Buffer.from([0xff, 0xfb]), audio]));
    await coverLib.retag(mp3File, { title: '江南', artist: '林俊杰', album: '' }, gotCover);
    const mp3 = fs.readFileSync(mp3File);
    assert.strictEqual(mp3.toString('ascii', 0, 3), 'ID3');
    assert.ok(mp3.indexOf('APIC') >= 0 && mp3.indexOf(jpeg) >= 0, 'mp3 APIC embedded');
    assert.ok(mp3.slice(mp3.length - audio.length).equals(audio), 'mp3 audio untouched');
    fs.readdirSync(tagDir).forEach(f => fs.unlinkSync(path.join(tagDir, f)));
    fs.rmdirSync(tagDir);
    // download: 4 parallel Range chunks when the CDN honours Range,
    // plain single stream when it does not; bytes verified either way
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lossless-dl-'));
    const song = Buffer.concat([flacHead(16, 44100, 268),
        Buffer.alloc(5 * 1024 * 1024, 0x33), flacFrame(3000)]);
    const cand = { source: '酷狗', title: '江南', artist: '林俊杰', duration: 268, hash: 'x' };
    let active = 0, maxActive = 0, rangeCalls = 0;
    const rangeUp = { request: async (url, opts) => {
        const m = /bytes=(\d+)-(\d+)/.exec((opts.headers || {}).Range || '');
        if (!opts.streamTo) { // probe
            return { status: 206, body: song.slice(0, 1),
                headers: { 'content-range': 'bytes 0-0/' + song.length } };
        }
        rangeCalls++; active++; maxActive = Math.max(maxActive, active);
        await new Promise(r => setTimeout(r, 30));
        const slice = song.slice(Number(m[1]), Number(m[2]) + 1);
        opts.streamTo.write(slice);
        if (opts.onProgress) opts.onProgress(slice.length, slice.length);
        active--;
        return { status: 206, body: null, bytes: slice.length,
            headers: { 'content-range':
                'bytes ' + m[1] + '-' + m[2] + '/' + song.length } };
    } };
    const dlSources = new Sources(rangeUp, dlDir, console);
    dlSources.byName['酷狗'] = { links: async () => ['https://cdn.example/x.flac'] };
    const dlFile = path.join(dlDir, 'x.flac');
    const dlInfo = await dlSources.download(cand, dlFile, null);
    assert.strictEqual(dlInfo.bytes, song.length);
    assert.ok(fs.readFileSync(dlFile).equals(song), 'ranged download byte-identical');
    assert.strictEqual(rangeCalls, 4, 'four range chunks');
    assert.ok(maxActive > 1, 'chunks in parallel');
    // server ignores Range (probe dies on maxBody): plain stream fallback
    const plainUp = { request: async (url, opts) => {
        if (!opts.streamTo) { const e = new Error('文件太大'); e.code = 'TOO_LARGE'; throw e; }
        opts.streamTo.write(song);
        return { status: 200, headers: {}, body: null, bytes: song.length };
    } };
    const plainSources = new Sources(plainUp, dlDir, console);
    plainSources.byName['酷狗'] = { links: async () => ['https://cdn.example/x.flac'] };
    const plainFile = path.join(dlDir, 'y.flac');
    await plainSources.download(cand, plainFile, null);
    assert.ok(fs.readFileSync(plainFile).equals(song), 'plain fallback byte-identical');
    // cached playback start: slow clock + PLAYING state must not get a
    // blind PLAY kick (toggle would pause it); still clock on the tagged
    // file falls back to a metadata-free copy that plays
    const taggedHead = Buffer.concat([flacHead(16, 44100, 217),
        Buffer.alloc(1024, 0x44)]);
    // give the head a picture block after STREAMINFO (34-byte body)
    const picBody = Buffer.alloc(64, 0x50);
    const picHead = Buffer.alloc(4); picHead[0] = 6; picHead.writeUIntBE(picBody.length, 1, 3);
    const infoHead = Buffer.alloc(4); infoHead[0] = 0; infoHead.writeUIntBE(34, 1, 3);
    const audioBytes = Buffer.alloc(2048, 0x61);
    const taggedFile = path.join(dlDir, 'tagged.flac');
    fs.writeFileSync(taggedFile, Buffer.concat([
        Buffer.from('fLaC'), infoHead, taggedHead.slice(8, 42),
        Buffer.from([0x86]), picHead.slice(1), picBody, audioBytes]));
    const strippedFile = path.join(dlDir, 'stripped.flac');
    await stripCopy(taggedFile, strippedFile);
    const stripped = fs.readFileSync(strippedFile);
    assert.strictEqual(stripped[4], 0x80, 'STREAMINFO is last block');
    assert.ok(stripped.slice(42).equals(audioBytes), 'strip keeps audioBytes bytes');
    assert.strictEqual(stripped.indexOf(0x50), -1, 'strip drops picture');

    function fakeSignals(clockFor, state) {
        const seen = { playFiles: [], buttons: [], staged: [] };
        const am = {}, pl = {};
        pl.getValue = async name => name === 'playerState' ?
            (typeof state === 'function' ? state() : state) :
            { elapsed: clockFor(seen.playFiles.length) };
        const signals = {
            proxy: async iface => iface.indexOf('CommandControl') >= 0 ? am : pl,
            on: async () => {},
            call: async (p, method, args) => {
                if (p === am) {
                    if (method === 'getListMainSources')
                        return { amError: 'E_OK', listMainSources: [{ name: 'OAPGenericMedia', sourceID: 3 }] };
                    if (method === 'getListMainSinks')
                        return { amError: 'E_OK', listMainSinks: [{ name: 'MediaSink_Front', sinkID: 5 }] };
                    if (method === 'getListMainConnections')
                        return { amError: 'E_OK', listMainConnections: seen.connected ?
                            [{ connectionID: 9, sourceID: 3, sinkID: 5, connectionState: 'CS_CONNECTED' }] : [] };
                    if (method === 'connect') { seen.connected = true; return { amError: 'E_OK', mainConnectionID: 9 }; }
                    return { amError: 'E_OK' };
                }
                if (method === 'playFile') {
                    seen.playFiles.push(args.path);
                    seen.staged.push(fs.readFileSync(args.path));
                    return { EntError: 'OK' };
                }
                if (method === 'sendButtonEvent') seen.buttons.push(args.button);
                return { EntError: 'OK' };
            },
        };
        seen.pl = pl; seen.am = am;
        return { signals, seen };
    }
    const fastOpts = { tmp: dlDir, observeMs: 400, kickAtMs: 100, sampleMs: 25 };
    // slow start: clock still for a while, state PLAYING, then advances
    let tick = 0;
    const slow = fakeSignals(() => (tick++ < 8 ? 0 : (tick - 8) * 250), 'PLAYER_STATE_PLAY');
    const p1 = new Player(slow.signals, console, fastOpts);
    await p1.play(taggedFile, 217);
    assert.strictEqual(slow.seen.playFiles.length, 1, 'slow start plays first try');
    assert.ok(slow.seen.buttons.indexOf('PLAY') < 0,
        'no PLAY kick while PLAYER_STATE_PLAY (enum is not "PLAYING")');
    // switching tracks: playFile supersedes, no STOP into the transition
    tick = 0;
    await p1.play(taggedFile, 217);
    assert.ok(slow.seen.buttons.indexOf('STOP') < 0, 'track switch sends no STOP');
    await p1.stop(false);
    // tagged file clock never moves; stripped copy does
    tick = 0;
    const stuck = fakeSignals(n => n < 2 ? 0 : (tick++ * 250), 'PLAYER_STATE_PAUSE');
    const p2 = new Player(stuck.signals, console, fastOpts);
    await p2.play(taggedFile, 217);
    assert.strictEqual(stuck.seen.playFiles.length, 2, 'stripped retry after still clock');
    assert.ok(stuck.seen.staged[1].slice(42).equals(audioBytes), 'retry staged stripped copy');
    await p2.stop(false);
    // concurrent play (double-tap cached song): superseded call must reject
    // as 已切歌, never crash on current.durationSec of a nulled current
    tick = 0;
    const conc = fakeSignals(() => (tick++ * 250), 'PLAYER_STATE_PLAY');
    const p3 = new Player(conc.signals, console, fastOpts);
    const first = p3.play(taggedFile, 270).then(() => 'ok', e => e.message);
    const second = p3.play(taggedFile, 270).then(() => 'ok', e => e.message);
    const outcomes = await Promise.all([first, second]);
    assert.ok(outcomes.indexOf('ok') >= 0, 'one concurrent play succeeds: ' + outcomes);
    assert.ok(outcomes.every(o => o === 'ok' || o === '已切歌'),
        'superseded play is clean, no duration crash: ' + outcomes);
    await p3.stop(false);


    // progressive: threshold / buffered-seconds estimates
    assert.strictEqual(thresholdBytes('flac', 30 * 1024 * 1024, 240), 768 * 1024,
        'typical FLAC buffers ~6s (768KiB), not the old 2MiB floor');
    assert.strictEqual(thresholdBytes('flac', 0, 0), 1024 * 1024, 'unknown size FLAC 1MiB');
    assert.ok(thresholdBytes('flac', 60 * 1024 * 1024, 240) <= 1024 * 1024,
        'hi-res FLAC capped 1MiB');
    assert.ok(thresholdBytes('flac', 8 * 1024 * 1024, 240) >= 512 * 1024,
        'low-rate FLAC keeps 512KiB floor');
    assert.strictEqual(thresholdBytes('lossy', 0, 0), 256 * 1024, 'unknown size lossy 256KiB');
    assert.ok(thresholdBytes('lossy', 10 * 1024 * 1024, 240) <= 512 * 1024, 'lossy capped 512KiB');
    // status line: buffer filling and sounding prefix are explicit
    assert.strictEqual(streamStatusText(
        { kind: 'flac', thresholdBytes: 1024 * 1024 },
        { got: 512 * 1024, total: 30 * 1024 * 1024 }), '缓冲中 0.5/1.0 MB');
    assert.strictEqual(streamStatusText(
        { kind: 'flac', playing: true },
        { got: 15 * 1024 * 1024, total: 30 * 1024 * 1024 }), '边下边播 FLAC 50%');
    assert.strictEqual(streamStatusText(
        { kind: 'flac', playing: true, retrying: true },
        { got: 0, total: 30 * 1024 * 1024 }), '边下边播·重试下载中 FLAC 0%');
    assert.strictEqual(streamStatusText(
        { kind: 'flac', prefixFailed: true, thresholdBytes: 1024 * 1024 },
        { got: 512 * 1024, total: 30 * 1024 * 1024 }), '',
        'fallback reason (busy) shows instead of buffer text');
    assert.ok(Math.abs(bufferedSeconds(2 * 1024 * 1024, 30 * 1024 * 1024, 240, 'flac') - 16) < 0.1,
        '2MiB of 30MiB/240s is ~16s');
    // pause is not failure: no lossy fallback after a successful FLAC
    // attempt even when the user paused during buffer-then-play
    assert.strictEqual(fallbackNeeded(true, false, true), false, 'paused FLAC: no fallback');
    assert.strictEqual(fallbackNeeded(true, false, false), false, 'succeeded FLAC: no fallback');
    assert.strictEqual(fallbackNeeded(false, false, false), true, 'failed FLAC: fallback');
    assert.strictEqual(fallbackNeeded(false, true, false), false, 'still sounding: no fallback');
    assert.strictEqual(fallbackNeeded(false, false, true), false, 'paused previous: no fallback');
    // reopen retries are bounded with backoff
    assert.strictEqual(reopenBackoffMs(1), 2000);
    assert.strictEqual(reopenBackoffMs(2), 4000);
    assert.strictEqual(reopenBackoffMs(3), 8000);
    assert.strictEqual(reopenBackoffMs(10), 30000, 'backoff capped');
    assert.ok(MAX_REOPEN_FAILS >= 3 && MAX_REOPEN_FAILS <= 8, 'retry cap sane');
    // VBR segment EOF: error seconds before the byte estimate is buffering
    assert.strictEqual(segmentErrorAction(13, 16), 'segment', 'early EOF is segment end');
    assert.strictEqual(segmentErrorAction(8, 16), 'segment', 'EOF at tolerance edge');
    assert.strictEqual(segmentErrorAction(5, 16), 'error', 'mid-segment error advances');
    assert.strictEqual(segmentErrorAction(100, 0), 'error', 'no segment: real error');
    // reopen seek: BMW clock wins, never clamped to the byte estimate
    assert.strictEqual(reopenSeekPos(19.5, 16, 16, 240), 19.5, 'clock past estimate kept');
    assert.strictEqual(reopenSeekPos(null, 15.8, 16, 240), 15.8, 'wall fallback');
    assert.strictEqual(reopenSeekPos(999, 16, 16, 240), 239.5, 'clamped to duration');
    assert.strictEqual(reopenSeekPos(0, 0, 16, 240), 0);
    // snapshot: STREAMINFO-only, total samples + MD5 zeroed, audio intact
    const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lossless-snap-'));
    const partFile = path.join(snapDir, 'x.flac.part');
    const snapFile = path.join(snapDir, 'x.stream.flac');
    const snapAudio = Buffer.alloc(300000, 0x62);
    const siBody = Buffer.alloc(34, 0x77);
    fs.writeFileSync(partFile, Buffer.concat([Buffer.from('fLaC'),
        Buffer.from([0x80, 0, 0, 34]), siBody, snapAudio]));
    await makeSnapshot(partFile, snapFile, 200000, 'flac');
    const snap = fs.readFileSync(snapFile);
    assert.strictEqual(snap.length, 42 + (200000 - 42), 'snapshot exact prefix size');
    assert.strictEqual(snap[4], 0x80, 'STREAMINFO last block');
    assert.strictEqual(snap[8 + 13] & 0x0f, 0, 'total samples high nibble zeroed');
    assert.ok(snap.slice(8 + 14, 8 + 34).every(b => b === 0), 'samples+MD5 zeroed');
    assert.ok(snap.slice(42).equals(snapAudio.slice(0, 200000 - 42)), 'audio frames untouched');
    let shortFailed = false;
    try { await makeSnapshot(partFile, snapFile, 400000, 'flac'); }
    catch (_) { shortFailed = true; }
    assert.ok(shortFailed, 'short snapshot fails loudly');
    fs.readdirSync(snapDir).forEach(x => fs.unlinkSync(path.join(snapDir, x)));
    fs.rmdirSync(snapDir);
    // watch: player error near segment end notifies buffering, never ends
    // the song; a mid-segment error still advances via onEnded
    async function watchCase(position, segmentEnd) {
        const fake = fakeSignals(() => position * 1000, 'PLAYER_STATE_PLAY');
        const p = new Player(fake.signals, console, fastOpts);
        let seg = 0, ended = 0;
        p.current = { file: 'x', tmpFile: null, tmpDir: null,
            startedAt: Date.now() - position * 1000, pausedAt: 0, pausedTotal: 0,
            durationSec: 240, seekSec: 0, segmentEndSec: segmentEnd,
            onSegmentEnded: () => { seg++; }, segmentNotified: false };
        p.onEnded = () => { ended++; };
        p.playerError = { EntError: 'EOF' };
        p.watch();
        await new Promise(r => setTimeout(r, 1300));
        clearInterval(p.watchTimer);
        return { seg, ended };
    }
    const earlyEof = await watchCase(12, 16);
    assert.strictEqual(earlyEof.seg, 1, 'early VBR EOF goes to buffering');
    assert.strictEqual(earlyEof.ended, 0, 'early VBR EOF does not skip the song');
    const midErr = await watchCase(4, 16);
    assert.strictEqual(midErr.seg, 0, 'mid-segment error is not buffering');
    assert.strictEqual(midErr.ended, 1, 'mid-segment error advances');

    // streaming: prefix itself downloads in parallel chunks and onReady
    // fires at the ~1MiB threshold, long before the whole file
    let streamActive = 0, streamMax = 0, readyBytes = 0, readyAtCalls = 0, streamCalls = 0;
    const streamUp = { request: async (url, opts) => {
        const m = /bytes=(\d+)-(\d+)/.exec((opts.headers || {}).Range || '');
        if (!opts.streamTo)
            return { status: 206, body: song.slice(0, 1),
                headers: { 'content-range': 'bytes 0-0/' + song.length } };
        streamCalls++; streamActive++;
        streamMax = Math.max(streamMax, streamActive);
        await new Promise(r => setTimeout(r, 20));
        const slice = song.slice(Number(m[1]), Number(m[2]) + 1);
        opts.streamTo.write(slice);
        if (opts.onProgress) opts.onProgress(slice.length, slice.length);
        streamActive--;
        return { status: 206, body: null, bytes: slice.length,
            headers: { 'content-range':
                'bytes ' + m[1] + '-' + m[2] + '/' + song.length } };
    } };
    const streamSources = new Sources(streamUp, dlDir, console);
    streamSources.byName['酷狗'] = { links: async () => ['https://cdn.example/x.flac'] };
    const streamFile = path.join(dlDir, 'stream.flac');
    await streamSources.download(cand, streamFile, null, false, {
        streaming: true,
        onReady: ready => { readyBytes = ready.bytes; readyAtCalls = streamCalls; },
    });
    assert.strictEqual(readyBytes, thresholdBytes('flac', song.length, 268),
        'onReady at the lowered threshold');
    assert.ok(readyBytes <= 1024 * 1024, 'prefix at most 1MiB');
    assert.ok(readyAtCalls < streamCalls, 'ready before remainder finished');
    assert.ok(streamMax > 1, 'prefix chunks in parallel');
    assert.ok(fs.readFileSync(streamFile).equals(song), 'streamed file byte-identical');
    // whole-file mode (progressive off, 0.1.119): no onReady/prefix,
    // parallel ranges still fetch the complete verified file, and the
    // status line is a download percentage
    assert.strictEqual(downloadStatusText(
        { title: '赤伶', got: 15 * 1024 * 1024, total: 30 * 1024 * 1024 }),
        '下载中 50%：赤伶');
    assert.strictEqual(downloadStatusText({ title: '赤伶', got: 5, total: 0 }),
        '下载中：赤伶');
    assert.strictEqual(downloadStatusText(null), '');
    let wholeReady = 0, wholeProgress = [];
    const wholeFile = path.join(dlDir, 'whole.flac');
    const wholeInfo = await streamSources.download(cand, wholeFile,
        (source, got, total) => wholeProgress.push([got, total]), false, {
            streaming: false,
            onReady: () => { wholeReady++; },
        });
    assert.strictEqual(wholeReady, 0, 'whole-file mode never fires prefix onReady');
    assert.ok(wholeInfo && wholeInfo.bytes === song.length, 'whole file verified');
    assert.ok(fs.readFileSync(wholeFile).equals(song), 'whole-file download byte-identical');
    assert.ok(wholeProgress.length > 1 &&
        wholeProgress[wholeProgress.length - 1][0] === song.length,
        'progress reaches 100% for the status line');
    // prefetch (next queue track, whole-file into cache): background
    // download completes without streaming, and a skip cancels it
    const preFile = path.join(dlDir, 'prefetch.flac');
    const preInfo = await streamSources.download(cand, preFile, null, false,
        { background: true, controller: createController() });
    assert.ok(preInfo && fs.readFileSync(preFile).equals(song),
        'prefetch background download caches the whole file');
    const slowUp = { request: async (url, opts) => {
        if (!opts.streamTo)
            return { status: 206, body: song.slice(0, 1),
                headers: { 'content-range': 'bytes 0-0/' + song.length } };
        await new Promise(r => setTimeout(r, 300));
        if (opts.controller && opts.controller.cancelled) {
            const e = new Error('已取消'); e.code = 'CANCELLED'; throw e;
        }
        throw new Error('should have been cancelled');
    } };
    const slowSources = new Sources(slowUp, dlDir, console);
    slowSources.byName['酷狗'] = { links: async () => ['https://cdn.example/x.flac'] };
    const skipController = createController();
    const skipPromise = slowSources.download(cand,
        path.join(dlDir, 'skip.flac'), null, false,
        { background: true, controller: skipController });
    setTimeout(() => skipController.cancel(), 50);
    let skipCode = '';
    try { await skipPromise; } catch (e) { skipCode = e.code || e.message; }
    assert.strictEqual(skipCode, 'CANCELLED', 'skip cancels prefetch download');
    // remainder failure behind a fired prefix: one retry round, onReady
    // latched (playback not restarted), download still succeeds
    let remainderFails = 8, retryNotified = 0, readyCount = 0; // 4 chunks x 2 attempts
    const flakyUp = { request: async (url, opts) => {
        const m = /bytes=(\d+)-(\d+)/.exec((opts.headers || {}).Range || '');
        if (!opts.streamTo)
            return { status: 206, body: song.slice(0, 1),
                headers: { 'content-range': 'bytes 0-0/' + song.length } };
        if (Number(m[1]) >= thresholdBytes('flac', song.length, 268) &&
            remainderFails > 0) {
            remainderFails--;
            throw new Error('CDN 中断');
        }
        const slice = song.slice(Number(m[1]), Number(m[2]) + 1);
        opts.streamTo.write(slice);
        if (opts.onProgress) opts.onProgress(slice.length, slice.length);
        return { status: 206, body: null, bytes: slice.length,
            headers: { 'content-range':
                'bytes ' + m[1] + '-' + m[2] + '/' + song.length } };
    } };
    const flakySources = new Sources(flakyUp, dlDir, console);
    flakySources.byName['酷狗'] = { links: async () => ['https://cdn.example/x.flac'] };
    const flakyFile = path.join(dlDir, 'flaky.flac');
    await flakySources.download(cand, flakyFile, null, false, {
        streaming: true,
        onReady: () => { readyCount++; },
        onDownloadRetry: () => { retryNotified++; },
    });
    assert.strictEqual(readyCount, 1, 'onReady latched across retry');
    assert.strictEqual(retryNotified, 1, 'retry round notified once');
    assert.ok(fs.readFileSync(flakyFile).equals(song), 'retry completes the FLAC');
    // fastFail snapshot: one attempt only, no second 6s observe window
    const dead = fakeSignals(() => 0, 'PLAYER_STATE_PAUSE');
    const pFast = new Player(dead.signals, console, fastOpts);
    let fastFailed = false;
    try {
        await pFast.play(taggedFile, 217,
            { fastFail: true, observeMs: 200, kickAtMs: 50, segmentEndSec: 8 });
    } catch (_) { fastFailed = true; }
    assert.ok(fastFailed, 'dead snapshot rejected');
    assert.strictEqual(dead.seen.playFiles.length, 1, 'fastFail is a single attempt');

    // Content-Range must match the requested interval, not just 206
    assert.deepStrictEqual(parseContentRange('bytes 10-19/100'),
        { start: 10, end: 19, total: 100 });
    assert.strictEqual(parseContentRange('bytes */100'), null);
    assert.ok(rangeMatches({ 'content-range': 'bytes 10-19/100' }, 10, 19, 100));
    assert.ok(!rangeMatches({ 'content-range': 'bytes 0-9/100' }, 10, 19, 100),
        'misplaced interval rejected');
    assert.ok(!rangeMatches({}, 10, 19, 100), 'missing Content-Range rejected');
    assert.ok(!rangeMatches({ 'content-range': 'bytes 10-19/999' }, 10, 19, 100),
        'wrong total rejected');
    const badRangeUp = { request: async (url, opts) => {
        const m = /bytes=(\d+)-(\d+)/.exec((opts.headers || {}).Range || '');
        if (!opts.streamTo)
            return { status: 206, body: song.slice(0, 1),
                headers: { 'content-range': 'bytes 0-0/' + song.length } };
        const slice = song.slice(0, Number(m[2]) - Number(m[1]) + 1);
        opts.streamTo.write(slice);
        return { status: 206, body: null, bytes: slice.length,
            headers: { 'content-range': 'bytes 0-' + (slice.length - 1) +
                '/' + song.length } };
    } };
    const badSources = new Sources(badRangeUp, dlDir, console);
    badSources.byName['酷狗'] = { links: async () => ['https://cdn.example/x.flac'] };
    let badRangeFailed = false;
    try { await badSources.download(cand, path.join(dlDir, 'bad.flac'), null); }
    catch (_) { badRangeFailed = true; }
    assert.ok(badRangeFailed, 'misplaced range chunks never reach the cache');
    assert.ok(!fs.existsSync(path.join(dlDir, 'bad.flac')), 'no bad cache file');
    // tail integrity: truncated FLAC/MP3 rejected, complete accepted
    const tailDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lossless-tail-'));
    const goodFlac = path.join(tailDir, 'good.flac');
    fs.writeFileSync(goodFlac, Buffer.concat([flacHead(16, 44100, 60),
        Buffer.alloc(1500000, 0x33), flacFrame(4000)]));
    assert.ok(verifyFlacFile(goodFlac, 60), 'complete FLAC tail accepted');
    const truncFlac = path.join(tailDir, 'trunc.flac');
    const goodBytes = fs.readFileSync(goodFlac);
    fs.writeFileSync(truncFlac, goodBytes.slice(0, goodBytes.length - 1000));
    assert.strictEqual(verifyFlacFile(truncFlac, 60), null,
        'truncated FLAC rejected by tail CRC');
    const mp3Frame = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]),
        Buffer.alloc(413, 0x55)]); // MPEG1 L3 128k/44.1k frame = 417 bytes
    const mp3Bytes = Buffer.concat(Array(1000).fill(mp3Frame));
    const goodMp3 = path.join(tailDir, 'good.mp3');
    fs.writeFileSync(goodMp3, mp3Bytes);
    assert.ok(verifyLossyFile(goodMp3, 26), 'complete MP3 tail accepted');
    const truncMp3 = path.join(tailDir, 'trunc.mp3');
    fs.writeFileSync(truncMp3, mp3Bytes.slice(0, mp3Bytes.length - 100));
    assert.strictEqual(verifyLossyFile(truncMp3, 26), null,
        'truncated MP3 rejected by tail frame');
    fs.readdirSync(tailDir).forEach(f => fs.unlinkSync(path.join(tailDir, f)));
    fs.rmdirSync(tailDir);
    // cache index: atomic write, corrupt rebuild + orphan sweep,
    // eviction skips the playing song instead of stopping at it
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lossless-cache-'));
    const indexFile = path.join(cacheDir, 'index.json');
    saveIndexAtomic(indexFile, [{ key: 'a', file: 'a.flac' }]);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(indexFile, 'utf8')),
        [{ key: 'a', file: 'a.flac' }], 'atomic index round-trips');
    assert.ok(!fs.readdirSync(cacheDir).some(f => f.indexOf('.tmp-') >= 0),
        'no index tmp left behind');
    fs.writeFileSync(path.join(cacheDir, 'a.flac'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(cacheDir, 'a.cover'), Buffer.alloc(100));
    fs.writeFileSync(path.join(cacheDir, 'orphan.flac'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(cacheDir, 'x.flac.part'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(cacheDir, 'keep.txt'), 'keep');
    fs.writeFileSync(indexFile, '{"truncated":');
    const rebuilt = loadCacheIndex(cacheDir, 768 * 1024 * 1024, console);
    assert.ok(rebuilt.rebuilt, 'corrupt index rebuilt');
    assert.strictEqual(rebuilt.index.length, 0, 'rebuilt index starts empty');
    assert.ok(!fs.existsSync(path.join(cacheDir, 'orphan.flac')), 'orphan swept');
    assert.ok(!fs.existsSync(path.join(cacheDir, 'a.flac')),
        'unindexed song swept after rebuild');
    assert.ok(!fs.existsSync(path.join(cacheDir, 'x.flac.part')), 'part swept');
    assert.ok(fs.existsSync(path.join(cacheDir, 'keep.txt')), 'unknown file kept');
    const evictIndex = [
        { key: 'playing', file: 'p.flac', bytes: 600, at: 1 },
        { key: 'old', file: 'o.flac', bytes: 600, at: 2 },
        { key: 'new', file: 'n.flac', bytes: 600, at: 3 }];
    evictIndex.forEach(e =>
        fs.writeFileSync(path.join(cacheDir, e.file), Buffer.alloc(e.bytes)));
    const evictTotal = evictToCap(evictIndex, cacheDir, 1000, 'playing');
    assert.ok(evictTotal <= 1000, 'cap reached despite oldest playing');
    assert.ok(evictIndex.some(e => e.key === 'playing'), 'playing song kept');
    assert.ok(!fs.existsSync(path.join(cacheDir, 'o.flac')), 'next-oldest evicted');
    fs.readdirSync(cacheDir).forEach(f => fs.unlinkSync(path.join(cacheDir, f)));
    fs.rmdirSync(cacheDir);
    // external pause/resume sync + stale watch callback after a switch
    let extState = 'PLAYER_STATE_PAUSE';
    const ext = fakeSignals(() => 30000, () => extState);
    const pExt = new Player(ext.signals, console, fastOpts);
    pExt.player = ext.seen.pl; pExt.am = ext.seen.am;
    const extEvents = [];
    pExt.onExternalPause = p => extEvents.push(p);
    pExt.current = { file: 'x', tmpFile: null, tmpDir: null,
        startedAt: Date.now() - 30000, pausedAt: 0, pausedTotal: 0,
        externalPaused: false, durationSec: 240, seekSec: 0,
        segmentEndSec: 0, onSegmentEnded: null, segmentNotified: false };
    pExt.watch();
    await new Promise(r => setTimeout(r, 1300));
    assert.ok(pExt.paused, 'external pause freezes bookkeeping');
    assert.deepStrictEqual(extEvents, [true], 'external pause notified');
    extState = 'PLAYER_STATE_PLAY';
    pExt.current.pausedAt -= 3000; // past the own-PAUSE grace period
    await new Promise(r => setTimeout(r, 1300));
    assert.ok(pExt.playing, 'external resume unfreezes bookkeeping');
    assert.deepStrictEqual(extEvents, [true, false], 'external resume notified');
    clearInterval(pExt.watchTimer);
    const stale = fakeSignals(() => 20000, 'PLAYER_STATE_PLAY');
    const pStale = new Player(stale.signals, console, fastOpts);
    pStale.player = stale.seen.pl; pStale.am = stale.seen.am;
    let staleEnded = 0;
    pStale.onEnded = () => { staleEnded++; };
    pStale.current = { file: 'x', tmpFile: null, tmpDir: null,
        startedAt: Date.now() - 20000, pausedAt: 0, pausedTotal: 0,
        externalPaused: false, durationSec: 10, seekSec: 0,
        segmentEndSec: 0, onSegmentEnded: null, segmentNotified: false };
    pStale.watch();
    pStale.playGen++; // a newer play() superseded this watch
    await new Promise(r => setTimeout(r, 1300));
    assert.strictEqual(staleEnded, 0, 'stale watch does not advance the queue');
    clearInterval(pStale.watchTimer);

    // Xinghai fourth source: only when the three sources yield no FLAC.
    // Mock token + /lx/api/ + CDN range download of the same song bytes.
    const xhCand = { source: '酷狗', title: '探故知', artist: '浅影阿',
        duration: 268, hash: 'h128', sqhash: 'sqhash1', albumId: '79427976',
        albumAudioId: '562721154' };
    function xinghaiUp(opts) {
        opts = opts || {};
        const calls = { token: 0, api: 0 };
        return { calls, request: async (url, o) => {
            if (url.indexOf('yy.kxwa.top/lx/api/token.php') >= 0) {
                calls.token++;
                if (opts.tokenFails && calls.token <= opts.tokenFails)
                    return { status: 200, headers: {},
                        body: Buffer.from('{"code":1,"data":{}}') };
                return { status: 200, headers: {}, body: Buffer.from(
                    '{"code":0,"data":{"token":"tk-test"}}') };
            }
            if (url.indexOf('yy.kxwa.top/lx/api/?') >= 0) {
                calls.api++;
                assert.ok(url.indexOf('source=kg') >= 0, 'kg platform');
                assert.ok(url.indexOf('mainHash=sqhash1') >= 0, 'sq hash sent');
                assert.strictEqual(o.headers['X-Token'], 'tk-test');
                if (opts.apiFails) throw new Error('星海宕机');
                if (opts.staleOnce && calls.api === 1)
                    return { status: 200, headers: {}, body: Buffer.from(
                        '{"code":403,"auth":{"tk_mismatch":true}}') };
                return { status: 200, headers: {}, body: Buffer.from(
                    '{"code":200,"url":"https://cdn.example/xh.flac"}') };
            }
            const m = /bytes=(\d+)-(\d+)/.exec((o.headers || {}).Range || '');
            if (!o.streamTo)
                return { status: 206, body: song.slice(0, 1),
                    headers: { 'content-range': 'bytes 0-0/' + song.length } };
            const slice = song.slice(Number(m[1]), Number(m[2]) + 1);
            o.streamTo.write(slice);
            return { status: 206, body: null, bytes: slice.length,
                headers: { 'content-range':
                    'bytes ' + m[1] + '-' + m[2] + '/' + song.length } };
        } };
    }
    // success: three sources empty -> Xinghai resolves + downloads FLAC
    const xhUp = xinghaiUp();
    const xhSources = new Sources(xhUp, dlDir, console);
    xhSources.byName['酷狗'] = { links: async () => [] };
    let xhNotified = 0;
    const xhInfo = await xhSources.download(xhCand,
        path.join(dlDir, 'xh.flac'), null, false,
        { onXinghai: () => { xhNotified++; } });
    assert.strictEqual(xhInfo.source, '星海·酷狗', 'xinghai source labelled');
    assert.strictEqual(xhInfo.kind, 'flac');
    assert.strictEqual(xhNotified, 1, 'status notified once');
    assert.ok(fs.readFileSync(path.join(dlDir, 'xh.flac')).equals(song));
    // token failure retries once, stale token refreshes once
    const xhUp2 = xinghaiUp({ tokenFails: 1, staleOnce: true });
    const xhSources2 = new Sources(xhUp2, dlDir, console);
    xhSources2.byName['酷狗'] = { links: async () => [] };
    await xhSources2.download(xhCand, path.join(dlDir, 'xh2.flac'), null);
    assert.strictEqual(xhUp2.calls.token, 3,
        'token retry + stale refresh'); // fail, ok, refresh after stale
    assert.strictEqual(xhUp2.calls.api, 2, 'api retried with fresh token');
    // backend down: download fails (main falls back to lossy), no hang
    const xhUp3 = xinghaiUp({ apiFails: true });
    const xhSources3 = new Sources(xhUp3, dlDir, console);
    xhSources3.byName['酷狗'] = { links: async () => [] };
    let xhFailed = false;
    try {
        await xhSources3.download(xhCand, path.join(dlDir, 'xh3.flac'), null);
    } catch (_) { xhFailed = true; }
    assert.ok(xhFailed, 'xinghai failure falls through');
    assert.ok(!fs.existsSync(path.join(dlDir, 'xh3.flac')));
    // three sources have FLAC: Xinghai never called
    const xhUp4 = xinghaiUp();
    const xhSources4 = new Sources(xhUp4, dlDir, console);
    xhSources4.byName['酷狗'] = { links: async () => ['https://cdn.example/xh.flac'] };
    await xhSources4.download(xhCand, path.join(dlDir, 'xh4.flac'), null);
    assert.strictEqual(xhUp4.calls.token + xhUp4.calls.api, 0,
        'xinghai untouched when three sources work');
    // lossy path never touches Xinghai either
    const xhUp5 = xinghaiUp();
    const xhSources5 = new Sources(xhUp5, dlDir, console);
    xhSources5.byName['酷狗'] = { linksLossy: async () => [] };
    let lossyFailed = false;
    try {
        await xhSources5.download(xhCand, path.join(dlDir, 'xh5.mp3'), null, true);
    } catch (_) { lossyFailed = true; }
    assert.ok(lossyFailed && xhUp5.calls.token === 0, 'lossy skips xinghai');

    // search: one hanging source must not block the others (8s budget,
    // injected short here), and all three failing is an error, not
    // an empty "没有找到无损"
    const searchSources = new Sources({ request: async () => { throw new Error('x'); } }, dlDir, console);
    searchSources.byName['酷狗'] = { search: async () => [{ title: '赤伶', artist: 'HITA', duration: 266, source: '酷狗' }] };
    searchSources.byName['酷我'] = { search: () => new Promise(r => setTimeout(() => r([{ title: '慢', artist: 'x', duration: 1, source: '酷我' }]), 500)) };
    searchSources.byName['咪咕'] = { search: async () => { throw new Error('咪咕挂了'); } };
    const partial = await searchSources.search('赤伶', false, 60);
    assert.strictEqual(partial.length, 1, 'partial search results survive a hanging source');
    assert.strictEqual(partial[0].title, '赤伶');
    searchSources.byName['酷狗'] = { search: async () => { throw new Error('酷狗挂了'); } };
    let searchThrew = '';
    try { await searchSources.search('赤伶', false, 60); } catch (e) { searchThrew = e.message; }
    assert.ok(searchThrew, 'all sources failing throws instead of empty results');
    // prefetch off by user decision 2026-12-24 (main.js cannot be
    // required here - it boots the app - so pin the switch statically)
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'apps', 'online_lossless', 'main.js'), 'utf8');
    assert.ok(/const PREFETCH_NEXT = false;/.test(mainSrc), 'prefetch switch off');
    assert.ok(/if \(!PREFETCH_NEXT\) return;/.test(mainSrc), 'prefetchNext early-returns');
    assert.ok(/const PROGRESSIVE_PLAYBACK = false;/.test(mainSrc), 'progressive stays off');
    // companion page: server error text + stale-search guard + play feedback
    const compSrc = fs.readFileSync(path.join(__dirname, '..', 'apps', 'online_lossless', 'companion.js'), 'utf8');
    assert.ok(compSrc.indexOf('searchSeq') >= 0, 'companion stale-search guard');
    assert.ok(compSrc.indexOf('点歌失败') >= 0, 'companion play error feedback');
    assert.ok(compSrc.indexOf('[data-i]') >= 0, 'search rows bind by data-i, not every .row');

    fs.readdirSync(dlDir).forEach(f => fs.unlinkSync(path.join(dlDir, f)));
    fs.rmdirSync(dlDir);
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
