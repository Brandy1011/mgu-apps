'use strict';
// Every shipped helper executable must ask for the MGU's dynamic loader. The head unit has it only at
// /lib/ld-linux-x86-64.so.2 (no /lib64); a helper linked for /lib64 fails there with "not found" /
// spawn ENOENT (GameStation without sound, native cores not starting). See tools/set_elf_interpreter.py.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const NATIVE = path.join(__dirname, '../native');
const MGU_LOADER = '/lib/ld-linux-x86-64.so.2';

function interpreter(file) {
    const b = fs.readFileSync(file);
    if (b.length < 64 || b.readUInt32BE(0) !== 0x7f454c46 || b[4] !== 2) return undefined;
    if (b.readUInt16LE(16) !== 2 && b.readUInt16LE(16) !== 3) return undefined;
    const phoff = Number(b.readBigUInt64LE ? b.readBigUInt64LE(0x20) : b.readUInt32LE(0x20));
    const size = b.readUInt16LE(0x36), count = b.readUInt16LE(0x38);
    for (let i = 0; i < count; i++) {
        const o = phoff + i * size;
        if (b.readUInt32LE(o) !== 3) continue;
        const off = Number(b.readBigUInt64LE(o + 8)), len = Number(b.readBigUInt64LE(o + 32));
        return b.slice(off, off + len).toString('latin1').split('\0')[0];
    }
    return null;   // static or a shared library
}

const checked = [];
fs.readdirSync(NATIVE).forEach(dir => {
    const full = path.join(NATIVE, dir);
    if (!fs.statSync(full).isDirectory()) return;
    fs.readdirSync(full).forEach(name => {
        const file = path.join(full, name);
        if (!fs.statSync(file).isFile() || !(fs.statSync(file).mode & 0o111)) return;
        const interp = interpreter(file);
        if (interp === undefined || interp === null) return;
        assert.strictEqual(interp, MGU_LOADER, dir + '/' + name + ' asks for ' + interp);
        checked.push(dir + '/' + name);
    });
});
['gamestation-audio/mgu-gamestation-audio', 'gamestation-retro/mgu-gamestation-retro', 'sound-pcm/mgu-sound-pcm']
    .forEach(f => assert.ok(checked.indexOf(f) >= 0, f + ' checked'));
console.log('ok: native helpers use the MGU loader ' + MGU_LOADER + ' (' + checked.join(', ') + ')');
