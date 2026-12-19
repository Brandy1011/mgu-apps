'use strict';
// Video Hub's car sound: the endpoint check and the CarLifeMedia route.
// On the car the PCM helper reports the negotiated SmartX endpoint in about 50 ms, with or without a connected
// route, but as the service user its exit is delayed by 10 s (BMW's logging library). Up to 0.4.8 the check
// waited for that exit and every attempt ended with "ALSA endpoint: probe timed out" (G31 log, issue #24).
// 0.4.9 ends the check at the status line (as Game Station 0.17.2) and checks before connecting anything.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawn} = require('child_process');
const {AudioRoute, CARLIFE_DEVICE} = require('../apps/mgu_video_hub/car_route');
const {probeService, probeChild} = require('../apps/mgu_video_hub/car_socket');
const {serve, DEVICES} = require('../native/gamestation-audio/server');

const quiet = {log() {}, error() {}};
const rejects = (promise, pattern) => promise.then(() => { throw new Error('expected a rejection: ' + pattern); },
    e => assert.ok(pattern.test(e.message), e.message));
const STATUS = '{"bufferFrames":3072,"periodFrames":1024}';

function manager() {
    const m = {methods: [], marked: false,
        links: [{mainConnectionID: 9, sourceID: 44, sinkID: 1024, connectionState: 'CS_CONNECTED'}]};   // CarPlay music
    const ok = {availability: 'A_AVAILABLE'}, off = {availability: 'A_UNAVAILABLE'};
    m.signals = {
        proxy: async iface => ({iface}),
        async call(p, method, args) {
            m.methods.push(method);
            if (method === 'hookSourceAvailablityStatusChange') { m.marked = args.availability.availability === 'A_AVAILABLE'; return {}; }
            if (method === 'getListMainSources') return {amError: 0, listMainSources: [
                {sourceID: 287, name: 'CarLifeMedia', availability: m.marked ? ok : off}, {sourceID: 44, name: 'CarPlayMedia', availability: ok}]};
            if (method === 'getListMainSinks') return {amError: 0, listMainSinks: [{sinkID: 1024, name: 'MediaSink_Front', availability: ok}]};
            if (method === 'getListMainConnections') {
                if (m.onLinks) m.onLinks();
                return {amError: 0, listConnections: m.links.map(c => Object.assign({}, c))};
            }
            if (method === 'connect') {
                assert.ok(m.marked, 'marked available before the connect');
                m.links.push({mainConnectionID: 40, sourceID: 287, sinkID: 1024, connectionState: 'CS_CONNECTED'});
                return {amError: 'E_OK', mainConnectionID: 40};
            }
            if (method === 'disconnect') {
                if (m.slowDisconnect) {
                    m.links.find(c => c.mainConnectionID === args.mainConnectionID).connectionState = 'CS_DISCONNECTING';
                    let polls = m.slowDisconnect;
                    m.onLinks = () => { if (polls-- === 0) { m.links = m.links.filter(c => c.connectionState !== 'CS_DISCONNECTING'); m.onLinks = null; } };
                } else m.links = m.links.filter(c => c.mainConnectionID !== args.mainConnectionID);
                return {amError: 'E_OK'};
            }
            throw new Error('unexpected ' + method);
        },
    };
    m.route = new AudioRoute(m.signals, {wait: async () => {}});
    m.probe = async device => { m.methods.push('probe'); assert.strictEqual(device, CARLIFE_DEVICE); };
    return m;
}

async function checkProbe() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-probe-'));
    // like PCM Output 0.4.0 on the car: the status line at once, then the exit hangs (and ignores SIGTERM)
    const lingering = path.join(dir, 'lingering-helper');
    fs.writeFileSync(lingering, '#!/bin/sh\ntrap "" TERM\necho \'' + STATUS + '\'\nsleep 2\n', {mode: 0o755});
    const sock = path.join(dir, 'pcm.sock');
    const server = serve({socket: sock, helper: lingering, log: quiet, devices: DEVICES});
    await new Promise(resolve => server.on('listening', resolve));
    try {
        const t = Date.now();
        await probeService(CARLIFE_DEVICE, sock, 1000);
        assert.ok(Date.now() - t < 900, 'the check ends at the status line, not at the exit: ' + (Date.now() - t) + ' ms');
        await rejects(probeService('smartx:CarPlayMain_CF_48_STEREO', sock, 1000), /Refused/);
    } finally { server.close(); }
    await rejects(probeChild(spawn('sh', ['-c', 'echo "ALSA open: No such device" >&2; exit 1']), 1000), /No such device/);
    const t = Date.now();
    await rejects(probeChild(spawn('sh', ['-c', 'echo "{}"; exec sleep 5']), 300), /probe timed out/);
    assert.ok(Date.now() - t < 900, 'a helper that never reports still times out');
    try { fs.rmSync(dir, {recursive: true, force: true}); } catch (_) { /* old Node */ }
    console.log('ok: Video Hub endpoint check ends at the helper status line (lingering helper)');
}

async function checkRoute() {
    const allowed = () => true;
    const a = manager();
    assert.strictEqual(await a.route.acquire(allowed, a.probe), CARLIFE_DEVICE);
    assert.ok(a.methods.indexOf('probe') >= 0 && a.methods.indexOf('probe') < a.methods.indexOf('connect'), 'checked before the connect');
    assert.strictEqual(a.route.info.state, 'Connected');
    await a.route.release();
    assert.strictEqual(a.marked, false);
    assert.deepStrictEqual(a.links.map(c => c.mainConnectionID), [9], 'CarPlay is left alone');

    // a failed check connects nothing and leaves nothing marked available: the radio keeps the speakers
    const b = manager();
    await rejects(b.route.acquire(allowed, async () => { throw new Error('ALSA endpoint: probe timed out'); }), /probe timed out/);
    assert.ok(!b.methods.includes('connect'), 'no connect after a failed check');
    assert.ok(!b.route.owner);
    assert.strictEqual(b.marked, false);
    assert.deepStrictEqual(b.links.map(c => c.mainConnectionID), [9]);
    assert.strictEqual(await b.route.acquire(allowed, b.probe), CARLIFE_DEVICE, 'the next attempt works');

    // a busy head unit reports our link as disconnecting for a while: release waits for it (was 360 ms)
    b.slowDisconnect = 6;
    await b.route.release();
    assert.ok(!b.route.owner, 'released once AudioManager confirmed it');
    assert.deepStrictEqual(b.links.map(c => c.mainConnectionID), [9]);
    console.log('ok: Video Hub CarLifeMedia route checks the endpoint first and waits for a slow disconnect');
}

(async () => {
    await checkProbe();
    await checkRoute();
})().catch(e => { console.error(e); process.exit(1); });
