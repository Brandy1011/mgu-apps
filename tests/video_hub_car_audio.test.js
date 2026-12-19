'use strict';
// Video Hub 0.4.0 (issue #24): the sound on the car speakers. The decoder's PCM (48 kHz stereo) goes to the
// mgu-gamestation-audio service once the BMW route is connected (carSink); the service socket never gets
// SIGSTOP (its kill() closes it): pausing and holding stop only the audio decoder.
const assert = require('assert');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');
const cp = require('child_process');
const { VideoBridge } = require('../apps/mgu_video_hub/video_bridge');

async function main() {
    const spawned = [], original = cp.spawn, pcm = [], signals = [];
    cp.spawn = (cmd, args) => {
        const p = new EventEmitter(); p.args = args; p.stdout = new PassThrough();
        p.kill = sig => signals.push('dec:' + sig);
        spawned.push(p); return p;
    };
    let device = null, outKills = 0;
    const spawnCar = (cmd, dev) => {
        device = cmd + ' ' + dev;
        const c = new EventEmitter();
        c.stdin = new Writable({ write(b, enc, cb) { pcm.push(Buffer.from(b)); cb(); } });
        c.stdout = new PassThrough(); c.stderr = new PassThrough();
        c.kill = () => { outKills++; };
        return c;
    };
    const events = [];
    const bridge = new VideoBridge({ warn() {} }, { ffmpeg: '/test/ffmpeg', aplay: null, resolver: null, spawnCar,
        carSink: () => Promise.resolve('plug:smartx:CarLifeMedia_CF_48_STEREO'),
        onEvent: (l, e, d) => events.push(e + ' ' + d),
        dspClient: { PcmFilter: PassThrough } });
    try {
        bridge.playing = true; bridge.frames = 5; bridge.position = 12.4; bridge.generation = 7;
        bridge._startCarAudio('/test/v.mp4', 7);
        await new Promise(r => setTimeout(r, 20));
        assert.strictEqual(device, 'play plug:smartx:CarLifeMedia_CF_48_STEREO', 'PCM goes to the CarLifeMedia endpoint through the service');
        const dec = spawned[0];
        assert.ok(dec.args.includes('48000') && dec.args.includes('s16le'), '48 kHz S16_LE for the SmartX endpoint');
        assert.strictEqual(dec.args[dec.args.indexOf('-ss') + 1], '12.4', 'the sound starts where the picture is by then');
        dec.stdout.write(Buffer.alloc(4096, 1));
        await new Promise(r => setImmediate(r));
        assert.strictEqual(Buffer.concat(pcm).length, 4096, 'decoded PCM reaches the car');
        assert.strictEqual(bridge.warning, '', 'no warning while the car plays the sound');
        bridge.pause(); bridge.pause();
        bridge._holdAudio(true); bridge._holdAudio(false);
        assert.deepStrictEqual(signals, ['dec:SIGSTOP', 'dec:SIGCONT', 'dec:SIGSTOP', 'dec:SIGCONT'], 'only the decoder is signalled');
        assert.strictEqual(outKills, 0, 'the service socket stays open while paused');
        bridge._stopAudio();
        assert.strictEqual(outKills, 1, 'stopping closes the service socket');

        // a route that cannot be connected: a warning, the picture plays on
        const b2 = new VideoBridge({ warn() {} }, { ffmpeg: '/test/ffmpeg', aplay: null, resolver: null, spawnCar,
            carSink: () => Promise.reject(new Error('BMW front speakers unavailable')), onEvent: () => {} });
        b2.playing = true; b2.generation = 1;
        b2._startCarAudio('/test/v.mp4', 1);
        await new Promise(r => setTimeout(r, 20));
        assert.ok(/Car audio: BMW front speakers unavailable/.test(b2.warning), b2.warning);
        assert.strictEqual(b2.error, '');
        b2.stop();
        // stopped before the route answered: no sound starts
        const before = spawned.length;
        const b3 = new VideoBridge({ warn() {} }, { ffmpeg: '/test/ffmpeg', aplay: null, resolver: null, spawnCar,
            carSink: () => new Promise(r => setTimeout(() => r('plug:smartx:CarLifeMedia_CF_48_STEREO'), 10)), onEvent: () => {} });
        b3.playing = true; b3.generation = 1;
        b3._startCarAudio('/test/v.mp4', 1);
        b3.generation = 2;
        await new Promise(r => setTimeout(r, 30));
        assert.strictEqual(spawned.length, before, 'a stale route answer starts nothing');
        // the sound comes back by itself: a failed route is tried again, so is a service connection that broke
        let calls = 0, outs = [];
        const spawnCar2 = (cmd, dev) => { const c = spawnCar(cmd, dev); outs.push(c); return c; };
        const b4 = new VideoBridge({ warn() {} }, { ffmpeg: '/test/ffmpeg', aplay: null, resolver: null, spawnCar: spawnCar2, retryMs: 10,
            carSink: () => ++calls < 3 ? Promise.reject(new Error('BMW front speakers unavailable')) : Promise.resolve('plug:smartx:CarLifeMedia_CF_48_STEREO'),
            onEvent: () => {}, dspClient: { PcmFilter: PassThrough } });
        b4.playing = true; b4.generation = 1; b4.frames = 1; b4.position = 30;
        b4._startCarAudio('/test/v.mp4', 1);
        await new Promise(r => setTimeout(r, 150));
        assert.strictEqual(calls, 3, 'tried again until the route connected');
        assert.ok(b4.audioOut && outs.length === 1, 'sound on after the retries');
        assert.strictEqual(b4.warning, '', 'no warning left once it plays');
        b4.position = 41;
        outs[0].emit('close', 1);                          // the service went away
        assert.strictEqual(b4.audioOut, null);
        await new Promise(r => setTimeout(r, 80));
        assert.strictEqual(outs.length, 2, 'a broken service connection is made again');
        const dec4 = spawned[spawned.length - 1];
        assert.strictEqual(dec4.args[dec4.args.indexOf('-ss') + 1], '41', 'from where the video is by then');
        // Paused for long (the helper ends after 30 s without PCM): the retry waits for Resume, no sound in the pause.
        b4.pause();
        outs[1].emit('close', 1);
        await new Promise(r => setTimeout(r, 80));
        assert.strictEqual(outs.length, 2, 'no sound starts during a pause');
        b4.position = 52;
        b4.pause();
        await new Promise(r => setTimeout(r, 20));
        assert.strictEqual(outs.length, 3, 'the sound comes back with Resume');
        const dec5 = spawned[spawned.length - 1];
        assert.strictEqual(dec5.args[dec5.args.indexOf('-ss') + 1], '52');
        b4.stop();
        const n = calls;
        await new Promise(r => setTimeout(r, 80));
        assert.strictEqual(calls, n, 'nothing is retried after Stop');
        console.log('Video Hub car audio tests passed: CarLifeMedia via service, sync start, pause without closing, failures as warnings, retries until the sound plays, not into a pause');
    } finally { cp.spawn = original; bridge.dispose(); }
}
main().catch((e) => { console.error(e.stack); process.exit(1); });
