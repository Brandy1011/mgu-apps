'use strict';
// GameStation PCM through the mgu-gamestation-audio service (native/gamestation-audio/server.js) and the
// app's socket adapter (audio_socket.js), with the real helper on ALSA's null device.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawn} = require('child_process');
const {serve, DEVICES} = require('../native/gamestation-audio/server');
const {spawnService, probeService, probeChild, serviceUp} = require('../apps/mgu_gamestation/audio_socket');
const {AudioOutput} = require('../apps/mgu_gamestation/audio');

const HELPER = path.join(__dirname, '../native/gamestation-audio/mgu-gamestation-audio');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-audio-svc-'));
const sock = path.join(dir, 'pcm.sock');
const quiet = {log() {}, error() {}};
const rejects = (promise, pattern) => promise.then(() => { throw new Error('expected a rejection: ' + pattern); },
    e => assert.ok(pattern.test(e.message), e.message));

async function main() {
    assert.deepStrictEqual(DEVICES.filter(d => /carlife/i.test(d)), ['plug:smartx:CarLifeMedia_CF_48_STEREO', 'smartx:CarLifeMedia_CF_48_STEREO']);
    const component = JSON.parse(fs.readFileSync(path.join(__dirname, '../native/gamestation-audio/component.json'), 'utf8'));
    const unit = fs.readFileSync(path.join(__dirname, '../native/gamestation-audio/mgu-gamestation-audio.service'), 'utf8');
    assert.ok(/^User=nobody$/m.test(unit) && /^SupplementaryGroups=mgu_alsa$/m.test(unit) && /^Group=12202$/m.test(unit), 'nobody + SmartX group, app group on the socket');
    assert.ok(component.files.some(f => f.path === 'server.js') && component.units[0].name === 'mgu-gamestation-audio.service');
    const repo = JSON.parse(fs.readFileSync(path.join(__dirname, '../mgu-repo.json'), 'utf8'));
    const entry = (repo.components || repo.apps || []).concat(repo.tools || []).find(c => c.id === 'mgu-gamestation-audio') ||
        JSON.stringify(repo).indexOf('"mgu-gamestation-audio"') >= 0;
    assert.ok(entry, 'listed in mgu-repo.json');

    const server = serve({socket: sock, helper: HELPER, log: quiet, devices: DEVICES.concat(['null'])});
    await new Promise(resolve => server.on('listening', resolve));
    try {
        assert.ok(serviceUp(sock));
        assert.strictEqual((fs.statSync(sock).mode & 0o777), 0o660, 'socket for the app group only');
        await probeService('null', sock);
        let refused = null;
        try { await probeService('smartx:CarPlayMain_CF_48_STEREO', sock); } catch (e) { refused = e.message; }
        assert.ok(/Refused/.test(refused), 'other endpoints are refused by the service: ' + refused);

        // On the car the helper reports in ~50 ms but, as nobody, libdlt's exit handler kept 0.4.0 alive for
        // 10 s: the probe must succeed at the status line, not wait for the exit (0.17.1: 'probe timed out').
        const lingering = path.join(dir, 'lingering-helper');
        fs.writeFileSync(lingering, '#!/bin/sh\ntrap "" TERM\necho \'{"bufferFrames":3072,"periodFrames":1024}\'\nsleep 2\n', {mode: 0o755});
        const slowSock = path.join(dir, 'slow.sock');
        const slow = serve({socket: slowSock, helper: lingering, log: quiet, devices: DEVICES});
        await new Promise(resolve => slow.on('listening', resolve));
        try {
            const t = Date.now();
            await probeService('plug:smartx:CarLifeMedia_CF_48_STEREO', slowSock, 1000);
            assert.ok(Date.now() - t < 900, 'probe done at the status line: ' + (Date.now() - t) + ' ms');
        } finally { slow.close(); }
        // a direct child the same way; one that only fails or says nothing is still refused
        let t = Date.now();
        await probeChild(spawn('sh', ['-c', 'echo \'{"bufferFrames":3072,"periodFrames":1024}\'; exec sleep 5']), 1000);
        assert.ok(Date.now() - t < 900, 'direct probe done at the status line');
        await rejects(probeChild(spawn('sh', ['-c', 'echo "ALSA open: No such device" >&2; exit 1']), 1000), /No such device/);
        t = Date.now();
        await rejects(probeChild(spawn('sh', ['-c', 'echo "{}"; exec sleep 5']), 300), /probe timed out/);
        assert.ok(Date.now() - t < 900, 'a silent helper times out');

        // the adapter through AudioOutput, legacy path with device "null": status lines arrive, PCM is written
        let child = null;
        const audio = new AudioOutput('/tmp', {readDevice: () => 'null', spawn: (cmd, args) => (child = spawnService('play', args[0], sock))});
        audio.configure(true, 30, 'legacy');
        audio.setActive(true);
        const block = {rate: 48000, left: Float32Array.from({length: 800}, (_, i) => 0.1 * Math.sin(i / 8))};
        audio.write(block);
        assert.ok(child, 'helper started through the service');
        // the helper closes after 160 ms without input: keep feeding it like a running game
        let accepted = 0;
        for (let i = 0; i < 40; i++) { if (audio.write(block)) accepted++; await new Promise(r => setTimeout(r, 16)); }
        assert.ok(child.pcmStats, 'helper status through the socket');
        assert.ok(accepted >= 25, 'PCM accepted: ' + accepted);
        const closed = new Promise(resolve => child.once('close', resolve));
        await audio.stop();
        const code = await closed;
        assert.ok(code === 0 || code === 1, 'helper ended with the socket: ' + code);
        assert.ok(audio.diagnostics().written > 0 || audio.diagnostics().queued > 0);
    } finally {
        server.close();
    }
    console.log('ok: audio service: socket 0660, probe, endpoint allowlist, PCM through the adapter to the helper');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
