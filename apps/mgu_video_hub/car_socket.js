'use strict';
// Copied from apps/mgu_gamestation/audio_socket.js. The PCM helper through the mgu-gamestation-audio service (native/gamestation-audio/server.js), which
// holds the SmartX group the app lacks. spawnService() looks like the child process audio.js used to
// spawn directly: stdin takes PCM, stdout gives the helper's status lines, 'close' gives its exit code.
const net = require('net');
const fs = require('fs');
const EventEmitter = require('events');
const {PassThrough} = require('stream');

const SOCKET = '/run/mgu-gamestation-audio/pcm.sock';

function serviceUp(socketPath) {
    try { return fs.statSync(socketPath || SOCKET).isSocket(); } catch (_) { return false; }
}

function spawnService(cmd, device, socketPath) {
    const child = new EventEmitter(), sock = net.connect(socketPath || SOCKET);
    let rest = '', code = null, closed = false;
    child.stdin = sock;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => sock.destroy();
    child.awaitStats = true;        // PCM only after the helper reported the open device (the header is still queued)
    sock.write(JSON.stringify({cmd, device}) + '\n');
    sock.on('data', d => {
        rest += d.toString('utf8');
        if (rest.length > 8192) rest = rest.slice(-4096);
        const lines = rest.split('\n');
        rest = lines.pop();
        lines.forEach(line => {
            let v = null;
            try { v = JSON.parse(line); } catch (_) { return; }
            if (v && typeof v.exit === 'number') code = v.exit;
            else if (v && typeof v.stderr === 'string') child.stderr.write(v.stderr);
            else child.stdout.write(line + '\n');
        });
    });
    sock.on('error', e => {
        if (code === null) child.emit('error', new Error('Car audio service: ' + (e.code || e.message)));
    });
    sock.on('close', () => {
        if (closed) return;
        closed = true;
        setImmediate(() => child.emit('close', code === null ? 1 : code));
    });
    return child;
}

/** --probe through the service: resolves when the endpoint negotiates 48 kHz stereo S16_LE. */
function probeService(device, socketPath, timeout) {
    return new Promise((resolve, reject) => {
        const child = spawnService('probe', device, socketPath);
        let err = '', settled = false;
        const end = (e) => { if (settled) return; settled = true; clearTimeout(timer); child.kill(); e ? reject(e) : resolve(); };
        const timer = setTimeout(() => end(new Error('ALSA endpoint: probe timed out')), timeout || 1800);
        child.stdout.resume();
        child.stderr.on('data', d => { err += String(d); });
        child.on('error', e => end(e));
        child.on('close', code => end(code === 0 ? null : new Error('ALSA endpoint: ' + (err.trim().slice(-200) || 'exit ' + code))));
    });
}

module.exports = {SOCKET, serviceUp, spawnService, probeService};
