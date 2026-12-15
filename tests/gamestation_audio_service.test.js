'use strict';
// GameStation PCM through the mgu-gamestation-audio service (native/gamestation-audio/server.js) and the
// app's socket adapter (audio_socket.js), with the real helper on ALSA's null device.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {serve, DEVICES} = require('../native/gamestation-audio/server');
const {spawnService, probeService, serviceUp} = require('../apps/mgu_gamestation/audio_socket');
const {AudioOutput} = require('../apps/mgu_gamestation/audio');

const HELPER = path.join(__dirname, '../native/gamestation-audio/mgu-gamestation-audio');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-audio-svc-'));
const sock = path.join(dir, 'pcm.sock');
const quiet = {log() {}, error() {}};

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
