'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const {PassThrough} = require('stream');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {spawn, spawnSync} = require('child_process');
const {AudioRoute, DEVICE, CARLIFE_DEVICE} = require('../apps/mgu_gamestation/audio_route');
const {AudioOutput, PcmConverter, readFrontSource, halfRate, HELPER, HOLD_MS, BACKLOG_BYTES} = require('../apps/mgu_gamestation/audio');
const {ControllerServer} = require('../apps/mgu_gamestation/controller_server');

function checkPcm() {
    const pcm = new PcmConverter();
    const left = Float32Array.from([0, 0.5, -0.5, 0]);
    const right = Float32Array.from([0, 0, 0, 0]);
    // 48 kHz passes unchanged, two samples behind (the cubic interpolation reads two ahead).
    const stereo = Buffer.concat([pcm.convert({rate: 48000, left, right}, 1),
        pcm.convert({rate: 48000, left: new Float32Array(4), right: new Float32Array(4)}, 1)]);
    const lefts = [], rights = [];
    for (let i = 0; i < stereo.length; i += 4) { lefts.push(stereo.readInt16LE(i)); rights.push(stereo.readInt16LE(i + 2)); }
    assert.deepStrictEqual(lefts, [0, 0, 0, 16384, -16383, 0, 0, 0]);
    assert.ok(rights.every(v => v === 0));
    // A 10 kHz tone from a 32 kHz core keeps its level (linear interpolation lost about 2.7 dB).
    const tone = new PcmConverter();
    let sin = 0, cos = 0, count = 0;
    for (let b = 0; b < 30; b++) {
        const part = Float32Array.from({length: 640}, (_, i) => 0.5 * Math.sin(2 * Math.PI * 10000 * (b * 640 + i) / 32000));
        const out = tone.convert({rate: 32000, left: part}, 1);
        for (let i = 0; i < out.length; i += 4, count++) {
            if (b < 3) continue;
            const v = out.readInt16LE(i) / 32767, w = 2 * Math.PI * 10000 * count / 48000;
            sin += v * Math.sin(w); cos += v * Math.cos(w);
        }
    }
    const measured = 2 * Math.hypot(sin, cos) / (count - 3 * 960), db = 20 * Math.log10(measured / 0.5);
    assert.ok(db > -1.5 && db < 0.5, '10 kHz from 32 kHz within 1.5 dB (' + db.toFixed(2) + ' dB)');
    pcm.reset();
    let samples = 0;
    for (let i = 0; i < 60; i++) {
        const block = pcm.convert({rate: 32000, left: new Float32Array(i % 3 === 0 ? 534 : 533).fill(1)}, 0.5);
        assert.strictEqual(block.readInt16LE(0), 16384);
        assert.strictEqual(block.readInt16LE(2), 16384);
        samples += block.length / 4;
    }
    assert.ok(Math.abs(samples - 48000) <= 1, 'resampling preserves long-term sample count');
    const pattern = Float32Array.from({length: 1600}, (_, i) => Math.sin(i / 19) * 0.95);
    const whole = new PcmConverter().convert({rate: 44100, left: pattern}, 1);
    const split = new PcmConverter();
    const segments = [pattern.subarray(0, 47), pattern.subarray(47, 546), pattern.subarray(546)];
    const stitched = Buffer.concat(segments.map(left => split.convert({rate:44100, left}, 1)));
    assert.strictEqual(whole.length, stitched.length, 'resampler retains phase across block lengths');
    for (let i = 0; i < whole.length; i += 2)
        assert.ok(Math.abs(whole.readInt16LE(i) - stitched.readInt16LE(i)) <= 1, 'split PCM matches a continuous stream');
    assert.throws(() => pcm.convert({rate: 100, left}, 1), /Invalid emulator PCM/);
    for (const count of [532, 580, 534]) {
        const timed = pcm.convert({rate: 32000, left: new Float32Array(count), frameSamples: 800}, 1);
        assert.strictEqual(timed.length, 3200, 'variable SNES DSP output stays aligned to a video frame');
    }
}

function checkOutput() {
    let clock = 1000, child, runs = 0, endpoint = '';
    const audio = new AudioOutput('/tmp', {readDevice: () => endpoint, now: () => clock, spawn(command, args) {
        assert.strictEqual(command, HELPER);
        assert.deepStrictEqual(args, ['test']);
        runs++;
        child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stderr = new PassThrough();
        child.stdout = new PassThrough();
        child.stdin.resume();
        child.kill = signal => {
            assert.strictEqual(signal, 'SIGTERM');
            child.onceKilled = true;
        };
        return child;
    }});
    const block = {rate: 48000, left: new Float32Array(800).fill(0.5)};
    audio.configure(true, 30);
    audio.setActive(true);
    audio.write(block);
    assert.strictEqual(runs, 0);
    assert.ok(/No explicit/.test(audio.diagnostics().error));
    audio.stop();
    endpoint = 'test';
    audio.setActive(true);
    audio.write(block);
    assert.strictEqual(runs, 1);
    child.stdout.write('{"bufferFrames":3072,"periodFrames":768,"pendingFrames":960,');
    child.stdout.write('"underruns":1,"droppedFrames":20}\n');
    assert.strictEqual(audio.diagnostics().underruns, 1);
    assert.strictEqual(audio.diagnostics().deviceMs, 20);
    assert.strictEqual(audio.diagnostics().bufferMs, 64);
    assert.strictEqual(audio.diagnostics().periodMs, 16);
    assert.strictEqual(audio.diagnostics().droppedFrames, 20);
    // A stalled frame clock no longer restarts the stream: the helper plays silence through the gap.
    clock += 150;
    assert.strictEqual(audio.write(block), true, 'the stream stays open through a gap');
    assert.ok(!child.onceKilled, 'no restart after a gap');
    assert.strictEqual(audio.diagnostics().overflows, 0);
    // The service does not read: that block goes, the stream stays.
    Object.defineProperty(child.stdin, 'writableLength', {value: BACKLOG_BYTES + 4, configurable: true});
    assert.strictEqual(audio.write(block), false);
    assert.strictEqual(audio.diagnostics().overflows, 1);
    assert.ok(!child.onceKilled);
    delete child.stdin.writableLength;
    // A helper that ended for want of PCM (0.3.x: 160 ms) starts again at once on the same route, without an error.
    child.stderr.write('PCM input timed out');
    child.emit('close', 1);
    assert.strictEqual(audio.diagnostics().error, '');
    audio.write(block);
    assert.strictEqual(runs, 2, 'restarted with the next block');
    assert.strictEqual(audio.diagnostics().restarts, 1);
    // Pause: route and stream are held, setActive(false) keeps them until HOLD_MS ran out.
    audio.hold();
    audio.setActive(false);
    assert.ok(audio.acceptsPcm() && !child.onceKilled && audio.diagnostics().held, 'held through a pause');
    clock += HOLD_MS - 1000;
    audio.setActive(true);
    assert.strictEqual(audio.write(block), true, 'resumed on the same stream');
    assert.strictEqual(runs, 2);
    assert.ok(!audio.diagnostics().held);
    audio.hold();
    clock += HOLD_MS + 1;
    audio.setActive(false);
    assert.ok(child.onceKilled && !audio.acceptsPcm(), 'released when the hold ran out');
    child.emit('close', null);
    audio.setActive(true);
    audio.write(block);
    assert.strictEqual(runs, 3);
    audio.stop();
    assert.ok(child.onceKilled);
    child.emit('close', null);
    audio.write(block);
    assert.strictEqual(runs, 3, 'no output while paused or stopped');
    audio.setActive(true);
    audio.write(block);
    child.emit('error', new Error('no ALSA device'));
    child.emit('close', 1);
    audio.write(block);
    assert.strictEqual(runs, 4, 'no spawn storm for a missing device');
    assert.strictEqual(audio.diagnostics().error, 'no ALSA device');
    audio.configure(true, 0);
    audio.setActive(true);
    audio.write(block);
    assert.strictEqual(runs, 4, 'muted output leaves the device closed');
}

async function checkSource() {
    const methods = [];
    const data = {
        getListMainSources: {listMainSources: [{sourceID: 5, name: 'CarPlayMedia'}, {sourceID: 6, name: 'Radio'}]},
        getListMainSinks: {listMainSinks: [{sinkID: 9, name: 'MediaSink_Front'}]},
        getListMainConnections: {listConnections: [{sourceID: 5, sinkID: 9, connectionState: 2},
            {sourceID: 6, sinkID: 9, connectionState: 'CS_DISCONNECTED'}]},
    };
    const route = await readFrontSource({
        proxy: async (type, instance) => {
            assert.strictEqual(type, 'org.genivi.am.commandinterface.CommandControl');
            assert.strictEqual(instance, '1');
            return {};
        },
        call: async (_, name) => {
            methods.push(name);
            assert.ok(data[name], 'AudioManager stays read-only');
            return Object.assign({amError: 'E_OK'}, data[name]);
        },
    });
    assert.strictEqual(route, 'CarPlayMedia');
    assert.deepStrictEqual(methods, Object.keys(data));
}
function audioManager() {
    const a = {methods: [], links: [], source: 'GameStationMedia', state: 'CS_CONNECTED'};
    const availability = {availability: 'A_AVAILABLE'};
    a.signals = {
        proxy: async () => ({}),
        async call(_, method, args, timeout) {
            assert.ok(timeout <= 1800);
            a.methods.push(method);
            if (method === 'getListMainSources') return {amError: 0, listMainSources: [
                {sourceID: 88, name: a.source, availability}, {sourceID: 44, name: 'CarPlayMedia', availability},
            ]};
            if (method === 'getListMainSinks') return {amError: 0, listMainSinks: [{sinkID: 12, name: 'MediaSink_Front', availability}]};
            if (method === 'getListMainConnections') return {amError: 0, listConnections: a.links.slice()};
            if (method === 'connect') {
                assert.deepStrictEqual(args, {sourceID: 88, sinkID: 12});
                if (a.unknown) throw Error('timeout');
                a.links.push(Object.assign({mainConnectionID: 33, connectionState: a.state}, args));
                if (a.onConnect) a.onConnect();
                return {amError: 'E_OK', mainConnectionID: 33};
            }
            assert.strictEqual(method, 'disconnect');
            assert.deepStrictEqual(args, {mainConnectionID: 33});
            a.links = a.links.filter(link => link.mainConnectionID !== args.mainConnectionID);
            return {amError: 0};
        },
    };
    a.route = new AudioRoute(a.signals, {wait: async () => {}});
    a.probe = async device => {
        assert.strictEqual(device, DEVICE);
        a.methods.push('probe');
    };
    return a;
}
async function rejects(promise, pattern) {
    try { await promise; }
    catch (error) { assert.ok(pattern.test(error.message), error.message); return; }
    assert.fail('Expected rejection ' + pattern);
}
async function checkRouting() {
    const a = audioManager(), allowed = () => true;
    const foreign = {mainConnectionID: 21, sourceID: 44, sinkID: 12, connectionState: 'CS_CONNECTING'};
    a.links.push(foreign);
    await rejects(a.route.acquire(allowed, a.probe), /occupied/);
    assert.ok(!a.methods.includes('connect') && !a.methods.includes('probe'));
    a.links = [{sourceID: 44, sinkID: 12}];
    await rejects(a.route.acquire(allowed, a.probe), /unrecognized/);
    assert.ok(!a.methods.includes('connect'));
    a.links.length = 0;
    a.source = 'SomethingElse';
    await rejects(a.route.acquire(allowed, a.probe), /missing or ambiguous/);
    a.source = 'GameStationMedia';
    const unknown = audioManager();
    unknown.unknown = true;
    await rejects(unknown.route.acquire(allowed, unknown.probe), /unconfirmed/);
    await unknown.route.release();
    await rejects(unknown.route.acquire(allowed, unknown.probe), /restart/);
    assert.ok(!unknown.methods.includes('disconnect'), 'unconfirmed connect grants no ownership');
    assert.strictEqual(unknown.methods.filter(m => m === 'connect').length, 1);
    await rejects(a.route.acquire(allowed, async () => { throw Error('ALSA probe refused'); }), /ALSA probe refused/);
    assert.strictEqual(a.links.length, 0);
    a.state = 'CS_CONNECTING';
    await rejects(a.route.acquire(allowed, a.probe), /timed out/);
    await a.route.release();
    a.state = 'CS_CONNECTED';
    assert.strictEqual(await a.route.acquire(allowed, a.probe), DEVICE);
    assert.strictEqual(a.route.info.state, 'Connected');
    assert.strictEqual(a.route.info.connectionID, 33);
    assert.ok(a.methods.lastIndexOf('probe') < a.methods.lastIndexOf('connect'));
    a.links.push(foreign);
    await rejects(a.route.check(), /Another BMW audio route/);
    await a.route.release();
    assert.deepStrictEqual(a.links, [foreign]);

    const reused = audioManager();
    await reused.route.acquire(allowed, reused.probe);
    reused.links = [{mainConnectionID: 33, sourceID: 44, sinkID: 12, connectionState: 2}];
    await reused.route.release();
    assert.ok(!reused.methods.includes('disconnect'));

    const interrupted = audioManager();
    let audio;
    interrupted.onConnect = () => audio.stop();
    audio = new AudioOutput('/tmp', {router: interrupted.route, probe: interrupted.probe,
        spawn() { assert.fail('Audio must not start after a cancelled route'); }});
    audio.configure(true, 30);
    audio.setActive(true);
    await audio.routeJob;
    assert.strictEqual(audio.acceptsPcm(), false);
    assert.deepStrictEqual(interrupted.links, []);
    assert.ok(interrupted.methods.includes('disconnect'));
}
/** Stock firmware: no GameStationMedia; CarLifeMedia (unavailable without a CarLife phone) as Moonride uses it. */
async function checkCarLife() {
    const methods = [], allowed = () => true;
    const unavailable = {availability: 'A_UNAVAILABLE'}, ok = {availability: 'A_AVAILABLE'};
    let links = [{mainConnectionID: 9, sourceID: 44, sinkID: 1024, connectionState: 'CS_CONNECTED'},       // CarPlay music
        {mainConnectionID: 5, sourceID: 287, sinkID: 1024, connectionState: 'CS_CONNECTED'}];              // left by a crash
    let marked = false;
    const signals = {
        proxy: async iface => ({iface}),
        async call(p, method, args) {
            methods.push(method);
            if (method === 'hookSourceAvailablityStatusChange') {
                assert.strictEqual(p.iface, 'org.genivi.am.routinginterface.RoutingControlObserver');
                assert.strictEqual(args.sourceID, 287);
                marked = args.availability.availability === 'A_AVAILABLE';
                return {};
            }
            if (method === 'getListMainSources') return {amError: 0, listMainSources: [
                {sourceID: 287, name: 'CarLifeMedia', availability: marked ? ok : unavailable}, {sourceID: 44, name: 'CarPlayMedia', availability: ok}]};
            if (method === 'getListMainSinks') return {amError: 0, listMainSinks: [{sinkID: 1024, name: 'MediaSink_Front', availability: ok}]};
            if (method === 'getListMainConnections') return {amError: 0, listConnections: links.slice()};
            if (method === 'connect') {
                assert.ok(marked, 'marked available before the connect');
                assert.deepStrictEqual(args, {sourceID: 287, sinkID: 1024});
                links.push({mainConnectionID: 40, sourceID: 287, sinkID: 1024, connectionState: 'CS_CONNECTED'});
                return {amError: 'E_OK', mainConnectionID: 40};
            }
            assert.strictEqual(method, 'disconnect');
            links = links.filter(c => c.mainConnectionID !== args.mainConnectionID);
            return {amError: 'E_OK'};
        },
    };
    const route = new AudioRoute(signals, {wait: async () => {}});
    const probed = [];
    assert.strictEqual(await route.acquire(allowed, async d => { probed.push(d); methods.push('probe'); }), CARLIFE_DEVICE);
    assert.deepStrictEqual(probed, ['plug:smartx:CarLifeMedia_CF_48_STEREO']);
    // the endpoint is checked before anything is connected (0.16.3 to 0.17.1 waited for the helper's exit)
    assert.ok(methods.indexOf('probe') >= 0 && methods.indexOf('probe') < methods.indexOf('connect'), 'probe before the connect');
    assert.deepStrictEqual(links.map(c => c.mainConnectionID), [9, 40], 'the leftover 287 link goes, CarPlay is left alone');
    assert.strictEqual(route.info.state, 'Connected');
    assert.ok(await route.check());
    await route.release();
    assert.deepStrictEqual(links.map(c => c.mainConnectionID), [9], 'only our own connection is disconnected');
    assert.strictEqual(marked, false, 'CarLifeMedia is unavailable again afterwards');

    // the driver switches to radio while playing: no automatic take-back until the next play interval
    await route.acquire(allowed, async () => {});
    links = links.filter(c => c.mainConnectionID !== 40);
    await rejects(route.check(), /switched to another source/);
    await route.release();
    assert.strictEqual(marked, false);
    await rejects(route.acquire(allowed, async () => {}), /pause and resume/);
    route.taken = false;
    assert.strictEqual(await route.acquire(allowed, async () => {}), CARLIFE_DEVICE);
    await route.release();

    // a failed probe connects nothing and leaves nothing marked available
    const connects = methods.filter(m => m === 'connect').length;
    await rejects(route.acquire(allowed, async () => { throw Error('ALSA endpoint: probe timed out'); }), /probe timed out/);
    assert.strictEqual(methods.filter(m => m === 'connect').length, connects, 'no connect after a failed probe');
    assert.strictEqual(marked, false);
    assert.ok(!route.owner);
    assert.deepStrictEqual(links.map(c => c.mainConnectionID), [9], 'nothing of ours connected');

    // AudioManager reports our link as disconnecting for a while (a busy head unit): release waits for it
    await route.acquire(allowed, async () => {});
    let slow = 5;
    const plain = signals.call;
    signals.call = async (p, method, args) => {
        if (method === 'disconnect') {
            methods.push(method);
            const own = links.find(c => c.mainConnectionID === args.mainConnectionID);
            own.connectionState = 'CS_DISCONNECTING';
            return {amError: 'E_OK'};
        }
        if (method === 'getListMainConnections' && slow-- === 0) links = links.filter(c => c.connectionState !== 'CS_DISCONNECTING');
        return plain(p, method, args);
    };
    await route.release();
    assert.ok(!route.owner, 'released once AudioManager confirmed it');
    assert.deepStrictEqual(links.map(c => c.mainConnectionID), [9]);
    signals.call = plain;
    console.log('ok: CarLifeMedia route (as Moonride): mark available, sweep leftover, connect, release, no take-back');
}
async function checkRoutedOutput() {
    const a = audioManager(), children = [];
    let now = 100;
    const audio = new AudioOutput('/tmp', {router: a.route, probe: a.probe, now: () => now,
        spawn(_, args) {
            assert.deepStrictEqual(args, [DEVICE]);
            const child = new EventEmitter();
            child.stdin = new PassThrough();
            child.stderr = new PassThrough();
            child.stdout = new PassThrough();
            child.stdin.resume();
            child.kill = () => setImmediate(() => child.emit('close', 0));
            children.push(child);
            return child;
        },
    });
    const block = {rate: 48000, left: new Float32Array(800).fill(0.2)};
    audio.configure(true, 30);
    audio.setActive(true);
    assert.strictEqual(audio.write(block), false, 'no PCM while discovering');
    await audio.routeJob;
    assert.strictEqual(audio.write(block), false, 'no PCM before ALSA acknowledgement');
    const stats = {bufferFrames:3072, periodFrames:768, pendingFrames:0, underruns:0, droppedFrames:0, writtenFrames:0};
    children[0].stdout.write(JSON.stringify(stats) + '\n');
    assert.strictEqual(audio.write(block), true);
    assert.strictEqual(audio.diagnostics().queued, 800);
    children[0].emit('error', Error('ALSA temporarily unavailable'));
    await audio.routeJob;
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(a.links.length, 0);
    audio.setActive(true);
    assert.strictEqual(children.length, 1, 'no process spawn loop');
    now += 2000;
    audio.setActive(true);
    await audio.routeJob;
    audio.write(block);
    children[1].stdout.write(JSON.stringify(stats) + '\n');
    assert.strictEqual(audio.write(block), true);
    // A pause holds the BMW connection; when nothing resumes it in HOLD_MS, service() lets it go.
    const links = a.links.length;
    audio.hold();
    audio.setActive(false);
    audio.service();
    await audio.routeJob;
    assert.ok(links > 0 && a.links.length === links, 'route held through a pause');
    now += HOLD_MS + 1;
    audio.service();
    await audio.routeJob;
    assert.strictEqual(a.links.length, 0, 'route released when the hold ran out');
    audio.setActive(true);
    for (let tick = 0; tick < 3; tick++) {          // the app's loop calls service(); the old process closes first
        await new Promise(resolve => setImmediate(resolve));
        audio.service();
        await audio.routeJob;
    }
    assert.ok(a.links.length > 0, 'connected again on resume');
    audio.write(block);
    children[children.length - 1].stdout.write(JSON.stringify(stats) + '\n');
    assert.strictEqual(audio.write(block), true);
    await audio.stop();
    assert.strictEqual(a.links.length, 0);
    assert.strictEqual(audio.write(block), false);
    audio.configure(true, 30, 'off');
    audio.setActive(true);
    assert.strictEqual(audio.acceptsPcm(), false);
}

async function checkNative() {
    if (process.env.GAMESTATION_NATIVE_AUDIO !== '1') return;
    const command = path.join(__dirname, '../native/gamestation-audio/mgu-gamestation-audio');
    assert.ok(fs.statSync(command).mode & 0o100);
    assert.strictEqual(spawnSync(command, ['default']).status, 2);
    assert.strictEqual(spawnSync(command, ['--probe', 'null']).status, 0);
    assert.strictEqual(spawnSync(command, ['smartx:CarPlayMain_CF_48_STEREO']).status, 2);
    assert.strictEqual(spawnSync(command, ['gamestation-missing-endpoint']).status, 1);
    let child;
    const audio = new AudioOutput('/tmp', {command, readDevice: () => 'null',
        spawn: (...args) => { child = spawn(...args); return child; }});
    audio.configure(true, 30);
    audio.setActive(true);
    const samples = Float32Array.from({length: 800}, (_, i) => 0.12 * Math.sin(i * Math.PI / 48));
    const silence = {rate: 48000, left: samples};
    audio.write(silence);
    assert.ok(child);
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({code, signal})));
    try {
        for (let i = 0; i < 24; i++) {
            await new Promise(resolve => setTimeout(resolve, 16));
            audio.write(silence);
        }
        const d = audio.diagnostics();
        assert.strictEqual(d.state, 'PCM');
        assert.strictEqual(d.error, '');
        assert.ok(d.written > 0 && d.queued >= d.written);
        console.log('ALSA null:', d.bufferMs, 'ms buffer,', d.periodMs, 'ms period,', d.written, 'PCM frames accepted');
        assert.ok(d.bufferMs > d.periodMs && d.deviceMs >= 0);
    } finally { audio.stop(); }
    assert.deepStrictEqual(await closed, {code: 0, signal: null});

    const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mgu-alsa-'));
    const library = path.join(mockDir, 'libasound.so.2');
    try {
        const compile = spawnSync('cc', ['-shared', '-fPIC', '-Wall', '-Werror', '-o', library,
            path.join(__dirname, 'gamestation_alsa_clock_mock.c')]);
        assert.strictEqual(compile.status, 0, String(compile.stderr));
        const mock = spawn(command, ['test'], {env: Object.assign({}, process.env, {LD_LIBRARY_PATH: mockDir, GS_MOCK_XRUN_FIRST: '1'})});
        const done = new Promise(resolve => mock.once('close', resolve));
        let reports = '';
        mock.stdout.on('data', data => { reports += data.toString(); });
        mock.stderr.resume();
        await new Promise(resolve => mock.stdout.once('data', resolve)); // device is open
        mock.stdin.write(Buffer.alloc(6000 * 4));     // more than the 96 ms the helper queues before it plays
        await new Promise(resolve => setTimeout(resolve, 60));
        mock.kill('SIGTERM');
        assert.strictEqual(await done, 0);
        const final = reports.trim().split('\n').map(JSON.parse).pop();
        assert.strictEqual(final.underruns, 1);
        assert.ok(final.writtenFrames >= 3072, 'underrun recovery retries the current block once');
    } finally {
        if (fs.existsSync(library)) fs.unlinkSync(library);
        fs.rmdirSync(mockDir);
    }

    // 0.4.0 bridges gaps with silence and ends only after a long idle time (here shortened).
    const idle = spawn(command, ['null'], {env: Object.assign({}, process.env, {GAMESTATION_PCM_IDLE_MS: '300'})});
    idle.stdout.resume();
    idle.stderr.resume();
    const timeout = await new Promise(resolve => idle.once('close', resolve));
    assert.strictEqual(timeout, 1, 'device closes if the app stops supplying input for good');
    console.log('ok: native ALSA null negotiation, stream, graceful stop, timeout and missing/protected device');
}

/** Output Phone / Auto with a phone that has its sound on: 24 kHz stereo blocks to the phone, no ALSA helper. */
async function checkPhone() {
    const half = halfRate(Buffer.from(new Int16Array([100, -100, 300, -300, 1000, 0, 2000, 10]).buffer));
    assert.deepStrictEqual(Array.from(new Int16Array(half.buffer, half.byteOffset, 4)), [200, -200, 1500, 5]);
    let listening = false, ok = true;
    const sent = [], spawned = [], fakeRouter = {info: {state: 'Idle'}, owner: null, uncertain: false,
        acquire: () => { spawned.push('acquire'); return new Promise(() => {}); }, release: () => Promise.resolve(), check: () => Promise.resolve(true)};
    const out = new AudioOutput('/nonexistent', {router: fakeRouter, spawn: () => { spawned.push('spawn'); throw new Error('no ALSA here'); },
        phone: {listening: () => listening, send: pcm => { sent.push(pcm); return ok; }}});
    const block = {rate: 48000, left: new Float32Array(800).fill(0.5)};
    out.configure(true, 100, 'phone');
    out.setActive(true);
    assert.strictEqual(out.acceptsPcm(), false, 'no phone listening: the cores skip PCM');
    assert.ok(!out.write(block));
    listening = true;
    out.setActive(true);
    assert.strictEqual(out.acceptsPcm(), true);
    assert.strictEqual(out.write(block), true);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].length, 400 * 4, '800 samples at 48 kHz are 400 stereo frames at 24 kHz');
    assert.strictEqual(sent[0].readInt16LE(0), 16384);
    assert.strictEqual(sent[0].readInt16LE(2), 16384, 'mono is centred');
    assert.deepStrictEqual(spawned, [], 'no ALSA helper and no BMW route for the phone');
    const d = out.diagnostics();
    assert.ok(/^Phone/.test(d.backend) && d.state === 'PCM' && d.phone.listening && d.phone.sent === 400);
    ok = false;
    assert.strictEqual(out.write(block), false, 'a lagging phone drops blocks');
    assert.strictEqual(out.diagnostics().phone.drops, 1);
    ok = true;
    // Auto: the car's speakers, even while a phone has its sound on
    out.configure(true, 100, 'auto');
    out.setActive(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(out.usingPhone(), false);
    assert.deepStrictEqual(spawned, ['acquire'], 'auto goes to the BMW route');
    const before = sent.length;
    out.write(block);
    assert.strictEqual(sent.length, before, 'nothing to the phone in auto');
    out.stop();
    console.log('ok: game sound to a phone: 24 kHz stereo, auto preference, drops, diagnostics');
}

/** The phone server sends game sound as binary WebSocket frames to the phone that switched it on. */
function checkPhoneServer() {
    const server = new ControllerServer(fs.mkdtempSync(path.join(os.tmpdir(), 'gs-sound-')), {}, {info() {}, warn() {}}, {port: 0});
    const written = [];
    const socket = {write: b => { written.push(b); return true; }, writableLength: 0, destroy() {}};
    const p = {socket, keys: {}, lastSeen: Date.now(), closed: false, buffered: Buffer.alloc(0), index: 0};
    server.players[0] = p;
    const mask = Buffer.from([1, 2, 3, 4]);
    const text = (obj) => {
        const data = Buffer.from(JSON.stringify(obj));
        const masked = Buffer.from(data.map((x, i) => x ^ mask[i & 3]));
        return Buffer.concat([Buffer.from([0x81, 0x80 | data.length]), mask, masked]);
    };
    assert.strictEqual(server.soundListening(), false);
    assert.strictEqual(server.sendSound(Buffer.alloc(16)), false);
    server.onData(p, text({type: 'sound', on: true}));
    assert.strictEqual(server.soundListening(), true);
    assert.strictEqual(server.sendSound(Buffer.alloc(1600, 7)), true);
    const f = written.pop();
    assert.strictEqual(f[0], 0x82, 'binary frame');
    assert.strictEqual(f[1], 126);
    assert.strictEqual(f.readUInt16BE(2), 1600);
    socket.writableLength = 1 << 20;
    assert.strictEqual(server.sendSound(Buffer.alloc(16)), false, 'a phone that lags behind gets no more blocks');
    socket.writableLength = 0;
    server.onData(p, text({type: 'sound', on: false}));
    assert.strictEqual(server.soundListening(), false);
    p.sound = true; p.lastSeen = Date.now() - 5000;
    assert.strictEqual(server.soundListening(), false, 'a silent phone does not count');
    console.log('ok: phone server: sound on/off, binary PCM frames, backlog limit');
}

checkPcm();
checkOutput();
checkPhoneServer();
checkPhone().then(checkSource).then(checkRouting).then(checkCarLife).then(checkRoutedOutput).then(checkNative).then(
    () => console.log('ok: PCM resampling, mono/stereo, volume, pause, errors, bounded output and owned route lifecycle'),
    error => { console.error(error); process.exitCode = 1; });
