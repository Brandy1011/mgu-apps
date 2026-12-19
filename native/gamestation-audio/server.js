'use strict';
// mgu-gamestation-audio service: plays GameStation's PCM into a SmartX endpoint on its behalf.
// SmartX endpoints belong to group mgu_alsa, which the OAP app's uid is not in; this service runs as
// nobody with that group (as Moonride's streaming service does) and only for the app's group (socket 0660).
// Protocol on the Unix socket, per connection: one JSON line {"cmd":"play"|"probe","device":"..."}, then
// (play) raw 48 kHz stereo S16_LE. Back: the helper's JSON status lines, {"stderr":"..."} and finally
// {"exit":code}. Closing the socket stops the helper, which drops its queue. A newer play replaces an older one.
const net = require('net');
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');

const SOCKET = process.env.MGU_GAMESTATION_AUDIO_SOCKET || '/run/mgu-gamestation-audio/pcm.sock';
const HELPER = process.env.MGU_GAMESTATION_AUDIO_HELPER || path.join(__dirname, 'mgu-gamestation-audio');
// Only the endpoints GameStation routes with AudioManager itself; the helper checks again.
const DEVICES = ['plug:smartx:CarLifeMedia_CF_48_STEREO', 'smartx:CarLifeMedia_CF_48_STEREO',
    'smartx:GameStationMedia_CF_48_STEREO', 'plug:smartx:GameStationMedia_CF_48_STEREO'];

function serve(options) {
    const o = options || {};
    const socketPath = o.socket || SOCKET, helper = o.helper || HELPER, log = o.log || console, devices = o.devices || DEVICES;
    let current = null;
    const server = net.createServer(client => {
        let header = '', child = null, done = false;
        const send = value => { if (!client.destroyed) client.write(JSON.stringify(value) + '\n'); };
        const finish = () => {
            if (done) return;
            done = true;
            if (current === client) current = null;
            if (child) { try { child.stdin.destroy(); } catch (_) { /* gone */ } try { child.kill('SIGTERM'); } catch (_) { /* gone */ } }
        };
        client.on('close', finish);
        client.on('error', finish);
        const onData = part => {
            if (child) { if (!child.stdin.destroyed) child.stdin.write(part); return; }
            header += part.toString('latin1');
            const end = header.indexOf('\n');
            if (end < 0) { if (header.length > 512) client.destroy(); return; }
            let request;
            try { request = JSON.parse(header.slice(0, end)); } catch (_) { request = null; }
            const rest = Buffer.from(header.slice(end + 1), 'latin1');
            if (!request || (request.cmd !== 'play' && request.cmd !== 'probe') || devices.indexOf(request.device) < 0) {
                send({stderr: 'Refused: unknown command or endpoint'}); send({exit: 2}); client.end(); return;
            }
            if (request.cmd === 'play') {
                if (current && current !== client) current.destroy();
                current = client;
            }
            child = spawn(helper, request.cmd === 'probe' ? ['--probe', request.device] : [request.device], {stdio: ['pipe', 'pipe', 'pipe']});
            child.stdin.on('error', () => {});
            child.on('error', e => { send({stderr: e.message}); });
            child.stdout.on('data', d => { if (!client.destroyed) client.write(d); });
            child.stderr.on('data', d => send({stderr: String(d).trim().slice(-240)}));
            child.on('close', code => { send({exit: code === null ? 1 : code}); client.end(); });
            if (rest.length) child.stdin.write(rest);
        };
        client.on('data', onData);
    });
    try { fs.unlinkSync(socketPath); } catch (_) { /* none */ }
    server.listen(socketPath, () => {
        try { fs.chmodSync(socketPath, 0o660); } catch (e) { log.error('[mgu-gamestation-audio] chmod: ' + e.message); }
        log.log('[mgu-gamestation-audio] listening on ' + socketPath);
    });
    return server;
}

if (require.main === module) {
    const server = serve();
    const stop = () => server.close(() => process.exit(0));
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
}

module.exports = {serve, DEVICES, SOCKET};
