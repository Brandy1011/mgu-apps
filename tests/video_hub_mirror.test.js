'use strict';

// Video Hub's cluster / HUD mirror against a fake cluster-render client: atlas layout,
// layer placement, per-output frame rate, parked-only drop, refusals, keep-alive and rows.
const assert = require('assert');
const { EventEmitter } = require('events');
const { ScreenMirror, fit, parseTargets, toAtlas } = require('../apps/mgu_video_hub/screen_mirror');
const { ClusterRender } = require('../apps/mgu_video_hub/cluster_render_client');
const { VideoBridge } = require('../apps/mgu_video_hub/video_bridge');

class FakeClient extends EventEmitter {
    constructor() {
        super();
        this.targets = 'map:1088x480,panel:1920x720,hud:800x480'; this.backend = 'id7';
        this.made = []; this.frames = []; this.dropped = []; this.connected = false; this.closed = false; this.next = 1;
    }
    connect() { this.connected = true; }
    close() { this.closed = true; }
    video(o) { const ref = this.next++; this.made.push(Object.assign({ref}, o)); return ref; }
    frame(ref, atlas, id) { this.frames.push({ref, bytes:atlas.length, first:atlas[0], id}); return true; }
    drop(ref) { this.dropped.push(ref); }
}

function checkAtlas() {
    const w = 8, h = 4, y = w * h, c = (w / 2) * (h / 2);
    const i420 = Buffer.alloc(y + 2 * c);
    for (let i = 0; i < y; i++) i420[i] = 1;
    for (let i = 0; i < c; i++) { i420[y + i] = 100 + i; i420[y + c + i] = 200 + i; }
    const a = toAtlas(i420, w, h);
    assert.strictEqual(a.length, w * h * 3 / 2);
    assert.ok(a.slice(0, y).every(v => v === 1), 'Y first, unchanged');
    // row 0 of the chroma rows: U row 0 (100, 101, 102, 103) then V row 0 (200 ...)
    assert.deepStrictEqual(Array.from(a.slice(y, y + w)), [100, 101, 102, 103, 200, 201, 202, 203]);
    assert.deepStrictEqual(Array.from(a.slice(y + w, y + 2 * w)), [104, 105, 106, 107, 204, 205, 206, 207]);
    assert.strictEqual(toAtlas(i420, w, h, a), a, 'the atlas buffer is reused');
    // the real client accepts exactly this size for a layer of w x h
    const cr = new ClusterRender('t');
    const ref = cr.video({target:'map', vw:640, vh:360});
    assert.strictEqual(cr.frameBytes(ref), toAtlas(Buffer.alloc(640 * 360 * 3 / 2), 640, 360).length);
}
function checkGeometry() {
    assert.deepStrictEqual(fit(1088, 480), {x:118, y:0, w:852, h:480});
    assert.deepStrictEqual(fit(800, 480), {x:0, y:14, w:800, h:450});
    assert.deepStrictEqual(parseTargets('map:1088x480,hud:800x480'), {map:{w:1088, h:480}, hud:{w:800, h:480}});
}
function frame() { return Buffer.alloc(640 * 360 * 3 / 2, 7); }

function checkMirror() {
    let t = 1000;
    const events = [];
    let client;
    const m = new ScreenMirror({client:() => (client = new FakeClient()), now:() => t, onEvent:(l, c, d) => events.push([l, c, d])});
    m.setActive(true);
    assert.strictEqual(m.active, false, 'off by default: nothing connects');
    assert.strictEqual(client, undefined);
    assert.deepStrictEqual(m.rows().map(r => r.state), ['off', 'off']);

    m.configure('both');
    m.frame(frame(), 640, 360);
    assert.strictEqual(client, undefined, 'frames before the player is active go nowhere');
    m.setActive(true);
    assert.ok(client.connected);
    m.frame(frame(), 640, 360);
    assert.strictEqual(client.made.length, 0, 'nothing is made before the service said hello');
    client.emit('ready');
    assert.deepStrictEqual(client.made.map(l => [l.target, l.x, l.y, l.w, l.h, l.vw, l.vh, l.fps, l.contend]),
        [['map', 118, 0, 852, 480, 640, 360, 15, true], ['hud', 0, 14, 800, 450, 640, 360, 10, true]],
        'the last frame is sent as soon as the service is ready');
    // handover: above a map app's video and Cluster Lyrics' exclusive overlay, hiding them only while drawn
    assert.ok(client.made.every(l => l.klass === 'overlay' && l.exclusive === true && l.z === 900),
        'an exclusive overlay: the map app and the lyrics are suspended under it, not covering it');
    assert.strictEqual(client.frames.length, 2);
    assert.ok(client.frames.every(f => f.bytes === 640 * 360 * 3 / 2));

    // rate: cluster 15 fps, HUD 10 fps
    client.frames.length = 0;
    for (let i = 1; i <= 15; i++) { t += 1000 / 15; m.frame(frame(), 640, 360); }
    const per = ref => client.frames.filter(f => f.ref === ref).length;
    assert.strictEqual(per(1), 15, 'cluster gets every frame');
    assert.ok(per(2) >= 9 && per(2) <= 10, 'HUD at most 10 a second, got ' + per(2));

    client.emit('layer', 1, 'shown', '');
    client.emit('target', 'hud', 'waiting', 'stock', 'slot taken');
    const rows = m.rows();
    assert.strictEqual(rows[0].state, 'ok'); assert.ok(/852 x 480/.test(rows[0].value));
    assert.strictEqual(rows[1].state, 'wait'); assert.ok(/stock/.test(rows[1].value), rows[1].value);

    // a paused picture is sent again before it stalls
    client.frames.length = 0;
    t += 2500; m.tick();
    assert.strictEqual(client.frames.length, 2, 'keep-alive for both layers');

    // the HUD refused: forgotten, the cluster keeps going
    client.emit('refused', 'layer', 2, 'too many video buffers on the display');
    assert.strictEqual(m.rows()[1].state, 'bad');
    client.frames.length = 0; t += 200; m.frame(frame(), 640, 360);
    assert.deepStrictEqual(client.frames.map(f => f.ref), [1]);

    // a new size makes the layers again
    t += 200; m.frame(Buffer.alloc(960 * 540 * 3 / 2), 960, 540);
    assert.ok(client.dropped.includes(1));
    assert.strictEqual(client.made[client.made.length - 1].vw, 960);

    // parked-only: inactive drops every layer at once, and the connection goes later
    m.setActive(false, 'car moving');
    assert.deepStrictEqual(Object.keys(m.layers), []);
    assert.ok(events.some(e => e[1] === 'mirror.layer_dropped' && /car moving/.test(e[2])));
    client.frames.length = 0; m.frame(frame(), 640, 360);
    assert.strictEqual(client.frames.length, 0, 'no frame after the drop');
    t += 9000; m.tick();
    assert.ok(client.closed, 'connection closed when unused');

    // only the cluster
    const m2 = new ScreenMirror({client:() => (client = new FakeClient()), now:() => t});
    m2.configure('cluster'); m2.setActive(true); client.emit('ready'); m2.frame(frame(), 640, 360);
    assert.deepStrictEqual(client.made.map(l => l.target), ['map']);
    m2.configure('off');
    assert.deepStrictEqual(client.dropped, [1], 'turning the setting off drops the layer');
    assert.strictEqual(m2.active, true); m2.setActive(true);
    // a car without a HUD target
    const m3 = new ScreenMirror({client:() => { client = new FakeClient(); client.targets = 'map:1088x480'; return client; }, now:() => t});
    m3.configure('hud'); m3.setActive(true); client.emit('ready'); m3.frame(frame(), 640, 360);
    assert.strictEqual(client.made.length, 0);
    assert.ok(/no hud target/.test(m3.rows()[1].value), m3.rows()[1].value);
}

/** Sound waits for the picture (start, stalls) and an audio problem is a warning, not a player error. */
function checkAudioHold() {
    const signals = [];
    const proc = name => ({kill:sig => signals.push(name + ':' + sig)});
    const b = new VideoBridge({warn() {}}, {ffmpeg:'/x/ffmpeg', aplay:null, resolver:null, shmDir:'/tmp'});
    b._startAudio('/v.mp4', 0);
    assert.strictEqual(b.error, '', 'a missing aplay does not make the video an error');
    assert.ok(/aplay/.test(b.warning));
    b.audioDec = proc('dec'); b.audioOut = proc('out'); b.playing = true;
    b._holdAudio(true); b._holdAudio(true);
    assert.deepStrictEqual(signals, ['dec:SIGSTOP', 'out:SIGSTOP'], 'held once');
    signals.length = 0;
    // a frame shown releases it
    b.frameSize = 4; b.fd = null; b.queue = [Buffer.alloc(4)]; b._tick();
    assert.deepStrictEqual(signals, ['dec:SIGCONT', 'out:SIGCONT']);
    signals.length = 0;
    // a stall (nothing decoded in time) after the first frame holds it again
    b.frames = 3; b.queue = []; b.decoderDone = false; b._tick();
    assert.deepStrictEqual(signals, ['dec:SIGSTOP', 'out:SIGSTOP']);
    assert.strictEqual(b.status, 'Buffering...');
    if (b.timer) clearTimeout(b.timer);
    b.audioDec = b.audioOut = null; b.playing = false; b.dispose();
}

checkAtlas(); checkGeometry(); checkMirror(); checkAudioHold();
console.log('Video Hub mirror tests passed: atlas layout, placement, rates, keep-alive, refusals, parked-only drop, audio waits for the picture');
