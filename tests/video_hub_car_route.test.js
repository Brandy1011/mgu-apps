'use strict';
// Video Hub's CarLifeMedia route: the SmartX port CarLifeMedia_CF_48_STEREO answers only once AudioManager
// has connected the source. 0.4.7 probed it before the connect and every attempt ended with
// "ALSA endpoint: probe timed out" (G31 log); the probe now follows the connect, as in Game Station 0.16.5.
const assert = require('assert');
const {AudioRoute, CARLIFE_DEVICE} = require('../apps/mgu_video_hub/car_route');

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
            if (method === 'getListMainConnections') return {amError: 0, listConnections: m.links.slice()};
            if (method === 'connect') {
                m.links.push({mainConnectionID: 40, sourceID: 287, sinkID: 1024, connectionState: 'CS_CONNECTED'});
                return {amError: 'E_OK', mainConnectionID: 40};
            }
            if (method === 'disconnect') { m.links = m.links.filter(c => c.mainConnectionID !== args.mainConnectionID); return {amError: 'E_OK'}; }
            throw new Error('unexpected ' + method);
        },
    };
    m.route = new AudioRoute(m.signals, {wait: async () => {}});
    // like the car: the port does not answer while CarLifeMedia is not connected
    m.probe = async device => {
        m.methods.push('probe');
        assert.strictEqual(device, CARLIFE_DEVICE);
        if (!m.links.some(c => c.sourceID === 287 && c.connectionState === 'CS_CONNECTED')) throw new Error('ALSA endpoint: probe timed out');
    };
    return m;
}

(async () => {
    const allowed = () => true;
    const a = manager();
    assert.strictEqual(await a.route.acquire(allowed, a.probe), CARLIFE_DEVICE);
    assert.ok(a.methods.indexOf('probe') > a.methods.indexOf('connect'), 'probe after the connect');
    assert.strictEqual(a.route.info.state, 'Connected');
    await a.route.release();
    assert.strictEqual(a.marked, false);
    assert.deepStrictEqual(a.links.map(c => c.mainConnectionID), [9], 'CarPlay is left alone');

    // a failed probe after the connect leaves nothing of ours connected or marked available
    const b = manager();
    let error = null;
    try { await b.route.acquire(allowed, async () => { throw new Error('ALSA endpoint: probe timed out'); }); } catch (e) { error = e; }
    assert.ok(error && /probe timed out/.test(error.message));
    assert.ok(!b.route.owner);
    assert.strictEqual(b.marked, false);
    assert.deepStrictEqual(b.links.map(c => c.mainConnectionID), [9], 'our connection is gone again');
    // and the next attempt works
    assert.strictEqual(await b.route.acquire(allowed, b.probe), CARLIFE_DEVICE);
    console.log('ok: Video Hub CarLifeMedia route probes the port after the connect');
})().catch(e => { console.error(e); process.exit(1); });
