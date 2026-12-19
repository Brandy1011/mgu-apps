'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {RetroGame, mask, stick} = require('../apps/mgu_gamestation/retro_core');
const {validRom, maxRom, byId, validNdsHeader, validN64Header, nesNative, nesMapper} = require('../apps/mgu_gamestation/core_registry');
const worker = path.join(__dirname, '../native/gamestation-retro/mgu-gamestation-retro');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function fixtures() {
    const gba = Buffer.alloc(32768);
    gba.writeUInt32LE(0xea00002e, 0); // Branch past the header.
    gba[0xb2] = 0x96;
    // Clear forced blank, write red to the BG palette and loop.
    [0xe59f0018, 0xe3a01000, 0xe1c010b0, 0xe59f0010, 0xe3a0101f,
        0xe1c010b0, 0xeafffffe, 0, 0x04000000, 0x05000000]
        .forEach((word, i) => gba.writeUInt32LE(word, 0xc0 + 4 * i));

    const a26 = Buffer.alloc(4096, 0xea);
    // Set TIA audio, write a background colour, then generate a scanline loop.
    Buffer.from('78a2ff9aa9048515a9078517a9058519a9428509a9028500850285028502a9008500' +
        'a2ff8502cad0fba2048502cad0fb4c14f0', 'hex').copy(a26);
    Buffer.from('00f000f0', 'hex').copy(a26, a26.length - 4);

    const a78 = Buffer.alloc(128 + 32768);
    a78.write('ATARI7800', 1);
    a78.writeUInt32BE(32768, 49);
    a78.write('ACTUAL CART DATA STARTS HERE', 100);
    Buffer.from('4c0080', 'hex').copy(a78, 128);
    Buffer.from('00800080', 'hex').copy(a78, a78.length - 4);

    const pce = Buffer.alloc(8192, 0xea);
    Buffer.from('4c00e0', 'hex').copy(pce);
    Buffer.from('00e000e000e000e000e0', 'hex').copy(pce, pce.length - 10);

    const vb = Buffer.alloc(65536);
    const ws = Buffer.alloc(65536);
    Buffer.from('ebfe', 'hex').copy(ws, ws.length - 16);
    const ngp = Buffer.alloc(32768);
    ngp.write('COPYRIGHT BY SNK CORPORATION');
    ngp.writeUInt32LE(0x200100, 0x1c);
    Buffer.from('68fe', 'hex').copy(ngp, 0x100);
    return {gba, a26, a78, pce, vb, ws, ngp};
}

// tests/fixtures/gamestation_nds_test.c: a scrolling gradient on the top screen (original program).
const NDS_ARM9 = '04d09fe5010000ebfeffffea00003f02090da0e30310a0e30690a0e3ff80a0e300c0a0e300e0a0e3010380e3021981e3' +
    '019389e37f8c88e3c41080e58010a0e30010c0e50103a0e30218a0e3001080e5ffa00ce2b020d9e1c00052e3fcffff1a0030a0e3' +
    '1a25a0e30e50a0e10560a0e10070a0e30240a0e11f1006e21f0b07e2807087e2016086e2810280e1020957e3010080e13e0e20e2' +
    'b200c4e0f5ffff1a013083e2015085e2022c82e2c00053e3edffff1aff001ee30300000a1a25a0e3b280c2e001a05ae2fcffff1a' +
    'b000d9e1c00050e3fcffff0a01c08ce201e08ee2daffffea';
function ndsFixture() {
    const arm9 = Buffer.from(NDS_ARM9, 'hex'), o9 = 0x200, o7 = 0x400, rom = Buffer.alloc(0x20000);
    rom.write('GSTEST', 0, 'ascii');
    rom.write('GSTS00', 12, 'ascii');
    [o9, 0x02000000, 0x02000000, arm9.length, o7, 0x037f8000, 0x037f8000, 4].forEach((v, i) => rom.writeUInt32LE(v, 0x20 + i * 4));
    rom.writeUInt32LE(o7 + 0x200, 0x80);
    rom.writeUInt32LE(0x4000, 0x84);
    rom.writeUInt16LE(require('../apps/mgu_gamestation/core_registry').ndsHeaderCrc(rom), 0x15e);
    arm9.copy(rom, o9);
    rom.writeUInt32LE(0xeafffffe, o7);                       // ARM7: b .
    return rom;
}

// Original test programs for the native SNES, Game Boy, Mega Drive and N64 cores (0.5.0).
function gbFixture() {
    const rom = Buffer.alloc(0x8000);
    Buffer.from('00c35001', 'hex').copy(rom, 0x100);               // nop; jp $0150
    rom.write('GSTEST', 0x134, 'ascii');
    // Original Game Boy mode: BGP = all dark, LCD on with the background, loop.
    Buffer.from('3effe0473e91e04018fe', 'hex').copy(rom, 0x150);
    let sum = 0; for (let i = 0x134; i < 0x14d; i++) sum = (sum - rom[i] - 1) & 0xff;
    rom[0x14d] = sum;
    return rom;
}
function snesFixture() {
    const rom = Buffer.alloc(0x8000);
    // sei; clc; xce; CGRAM[0] = red; screen on (full brightness); loop.
    Buffer.from('7818fb9c2121a91f8d22219c2221a90f8d002180fe', 'hex').copy(rom, 0);
    rom.write('GAMESTATION TEST     ', 0x7fc0, 'ascii');
    rom[0x7fd5] = 0x20; rom[0x7fd6] = 0; rom[0x7fd7] = 0x08; rom[0x7fd8] = 0; rom[0x7fd9] = 1;
    rom.writeUInt16LE(0x8000, 0x7ffc);                                 // emulation-mode reset vector
    rom.writeUInt16LE(0x8014, 0x7fea); rom.writeUInt16LE(0x8014, 0x7ffa); // NMI -> the loop
    rom.writeUInt16LE(0xffff, 0x7fdc); rom.writeUInt16LE(0, 0x7fde);
    let sum = 0; for (const b of rom) sum = (sum + b) & 0xffff;
    rom.writeUInt16LE(sum, 0x7fde); rom.writeUInt16LE(sum ^ 0xffff, 0x7fdc);
    return rom;
}
function mdFixture() {
    const rom = Buffer.alloc(0x20000);
    rom.writeUInt32BE(0x00fffe00, 0); rom.writeUInt32BE(0x200, 4);
    for (let v = 8; v < 0x100; v += 4) rom.writeUInt32BE(0x300, v);   // every other vector: the loop
    rom.write('SEGA MEGA DRIVE ', 0x100, 'ascii');
    rom.write('GAMESTATION TEST', 0x120, 'ascii');
    rom.writeUInt32BE(0, 0x1a0); rom.writeUInt32BE(rom.length - 1, 0x1a4);
    rom.write('JUE', 0x1f0, 'ascii');
    // TMSS unlock, VDP mode 5 with the display on, CRAM 0 = red, loop.
    Buffer.from('13fc008000c00011' + '13fc000200c00011' + '13fc009000c00011' + // PSG tone, full volume
        '103900a10001' + '0200000f' + '670a' + '23fc5345474100a14000' + '41f900c00004' +
        '30bc8004' + '30bc8144' + '20bcc0000000' + '33fc000e00c00000' + '60fe', 'hex').copy(rom, 0x200);
    Buffer.from('60fe', 'hex').copy(rom, 0x300);
    return rom;
}
// N64 MIPS: the PIF boot copies ROM 0x40..0x1000 to RSP DMEM and jumps there (no Nintendo IPL3 needed).
function n64Fixture() {
    const rom = Buffer.alloc(0x101000);
    rom.writeUInt32BE(0x80371240, 0); rom.writeUInt32BE(0x0f, 4); rom.writeUInt32BE(0x80000400, 8);
    rom.write('GAMESTATION TEST    ', 0x20, 'ascii');
    rom.write('NGSE', 0x3b, 'ascii');
    const code = [], lui = (rt, imm) => code.push(0x3c000000 | rt << 16 | imm);
    const ori = (rt, rs, imm) => code.push(0x34000000 | rs << 21 | rt << 16 | imm);
    const sw = (rt, base, off) => code.push(0xac000000 | base << 21 | rt << 16 | off);
    const li = (rt, v) => { lui(rt, v >>> 16); ori(rt, rt, v & 0xffff); };
    lui(8, 0xa440);                                                    // t0 = VI
    [[0x0c, 2], [0x14, 0x03e52239], [0x18, 0x20d], [0x1c, 0xc15], [0x20, 0x0c150c15], [0x24, 0x006c02ec],
        [0x28, 0x002501ff], [0x2c, 0x000e0204], [0x30, 0x200], [0x34, 0x400], [0x08, 320], [0x04, 0x100000],
        [0x00, 0x0000320e]].forEach(([off, v]) => { li(9, v); sw(9, 8, off); });
    lui(10, 0xa010); li(11, 0xf801f801); li(12, 320 * 240 * 2);        // red 16-bit pixels at 1 MiB
    code.push(10 << 21 | 12 << 16 | 12 << 11 | 0x21);                  // addu t4, t2, t4
    sw(11, 10, 0); code.push(0x24000000 | 10 << 21 | 10 << 16 | 4);    // loop: sw; addiu t2, 4
    code.push(0x14000000 | 10 << 21 | 12 << 16 | 0xfffd, 0);           // bne t2, t4, loop; nop
    code.push(0x1000ffff, 0);                                          // b .; nop
    code.forEach((w, i) => rom.writeUInt32BE(w >>> 0, 0x40 + i * 4));
    return rom;
}

/** Run a native core with direct video: frames go to /dev/shm, none through the pipe. */
function playDirect(id, source, options) {
    const file = '/dev/shm/mgu-video-gstest-' + process.pid + '-' + id;
    try { fs.unlinkSync(file); } catch (_) { /* none */ }
    let game, frames = 0, painted = 0, video = null;
    return new Promise((resolve, reject) => {
        game = new RetroGame(id, source, () => { painted++; }, Object.assign({
            name: 'test.' + id, helper: worker, videoFile: file, canRun: () => true, pads: () => [{a: true}, {}],
            onError: message => reject(new Error(id + ': ' + message)),
            onVideo: (f, w, h) => { video = {file: f, w, h}; },
            onFrame: () => {
                if (++frames < 30) return;
                try {
                    const head = Buffer.alloc(64), fd = fs.openSync(file, 'r');
                    fs.readSync(fd, head, 0, 64, 0);
                    const w = head.readUInt32LE(8), h = head.readUInt32LE(12), slot = head.readUInt32LE(20);
                    const frame = Buffer.alloc(w * h * 3 / 2), q = w * h / 4;
                    fs.readSync(fd, frame, 0, frame.length, 64 + slot * frame.length);
                    fs.closeSync(fd);
                    resolve({painted, video, head: Array.from({length: 10}, (_, i) => head.readUInt32LE(i * 4)),
                        y: frame.subarray(0, w * h), u: frame.subarray(w * h, w * h + q), v: frame.subarray(w * h + q), file});
                } catch (err) { reject(err); }
            },
        }, options));
        game.tick();
    }).then(result => {
        game.stop();
        return wait(game.id === 'nds' ? 2500 : 100).then(() => Object.assign(result, {removed: !fs.existsSync(file)}));
    }, error => { game.stop(); throw error; });
}

// Original Master System / Game Gear test program (mode 4, display on): tile 0 is colour 0 (red), green tiles
// in columns 0, 6, 25 and 31 (the Game Gear window spans columns 6-25), border colour 16 (blue).
function sega8Fixture(gg) {
    const rom = Buffer.alloc(32768), o = [];
    const out = (port, v) => o.push(0x3e, v, 0xd3, port);
    const reg = (r, v) => { out(0xbf, v); out(0xbf, 0x80 | r); };
    const vram = a => { out(0xbf, a & 0xff); out(0xbf, 0x40 | (a >> 8)); };
    const cram = a => { out(0xbf, a & 0xff); out(0xbf, 0xc0); };
    o.push(0xf3);
    reg(0, 0x04); reg(2, 0xff); reg(7, 0x00);
    vram(0x20);
    for (let r = 0; r < 8; r++) { out(0xbe, 0xff); out(0xbe, 0); out(0xbe, 0); out(0xbe, 0); }
    for (let row = 0; row < 24; row++) for (const col of [0, 6, 25, 31]) { vram(0x3800 + (row * 32 + col) * 2); out(0xbe, 1); out(0xbe, 0); }
    if (gg) { cram(0); out(0xbe, 0x0f); out(0xbe, 0); out(0xbe, 0xf0); out(0xbe, 0); cram(32); out(0xbe, 0); out(0xbe, 0x0f); }
    else { cram(0); out(0xbe, 0x03); out(0xbe, 0x0c); cram(16); out(0xbe, 0x30); }
    reg(1, 0x40);
    o.push(0x18, 0xfe);
    Buffer.from(o).copy(rom);
    rom.write('TMR SEGA', 0x7ff0);
    rom[0x7fff] = gg ? 0x6c : 0x4c;
    return rom;
}

/** Colour runs of one RGBA row, e.g. "G0-7 R8-47 ...". */
function runs(image, y) {
    const name = i => { const [r, g, b] = image.pixels.slice(i, i + 3); return r > 200 && g < 60 && b < 60 ? 'R' : g > 200 && r < 60 && b < 60 ? 'G' : b > 200 && r < 60 && g < 60 ? 'B' : '?'; };
    const out = [];
    let start = 0;
    for (let x = 1; x <= image.w; x++) {
        const at = (y * image.w + x) * 4;
        if (x === image.w || name(at) !== name(at - 4)) { out.push(name(at - 4) + start + '-' + (x - 1)); start = x; }
    }
    return out.join(' ');
}

/** The raw child: the given request words, all at once; the packets it answered with. */
function rawRun(core, name, rom, words, video) {
    const init = Buffer.alloc(8), requests = Buffer.alloc(words.length * 8);
    init.writeUInt32LE(rom.length, 0);
    words.forEach((word, i) => requests.writeUInt32LE(word >>> 0, i * 8));
    const result = spawnSync(worker, [core, name].concat(video ? [video] : []), {input: Buffer.concat([init, rom, requests]), maxBuffer: 64 << 20});
    const packets = [];
    for (let at = 0; at + 24 <= result.stdout.length;) {
        const [type, w, h, samples, save] = [0, 4, 8, 12, 16].map(o => result.stdout.readUInt32LE(at + o));
        packets.push({type, w, h, samples});
        at += 24 + (type === 2 ? w * h * 4 : 0) + (type === 1 ? 0 : samples * 4 + save);
    }
    return {status: result.status, packets};
}

function nesBattery(mapper) {
    const rom = Buffer.alloc(16 + 0x8000 + 0x2000);
    rom.write('NES\x1a', 0, 'binary');
    rom[4] = 2; rom[5] = 1;
    rom[6] = (mapper << 4) | 2; rom[8] = 1;
    // Write one SRAM byte, then repeatedly store P1's A bit in the next byte.
    Buffer.from('a9428d0060a9018d1640a9008d1640ad164029018d01604c05e0', 'hex').copy(rom, 16 + 0x6000);
    rom.writeUInt16LE(0xe000, 16 + 0x7ffc);
    return rom;
}

function play(id, bytes, save, name) {
    let game, run = true, frames = 0, image, sound;
    return new Promise((resolve, reject) => {
        const paint = (pixels, w, h) => { image = {pixels, w, h}; };
        const options = {
            name: name || 'test.' + id, helper: worker, save, canRun: () => run, pads: () => [{a: true}, {left: true}],
            onError: message => reject(new Error(id + ': ' + message)),
            onFrame: pcm => {
                try {
                    assert.ok(image && image.pixels.length === image.w * image.h * 4);
                    assert.strictEqual(image.pixels[3], 255);
                    assert.ok(pcm && pcm.left.length === pcm.right.length && pcm.left.length > 100);
                    if (pcm.left.some(value => value !== 0)) sound = true;
                    if (++frames === 8) {
                        run = false;
                        game.releaseInput();
                        const last = frames;
                        wait(55).then(() => {
                            assert.strictEqual(frames, last, 'no frames while held');
                            run = true;
                            game.tick();
                        }).catch(reject);
                    }
                    if (frames === 14) resolve({image, sound, battery: game.sram()});
                } catch (err) { reject(err); }
            },
        };
        game = id === 'nes' ? byId.nes.create(bytes, paint, options) : new RetroGame(id, bytes, paint, options);
        assert.ok(game.asynchronous, 'test runs the native backend');
        game.tick();
    }).then(result => { game.stop(); return result; }, error => { game.stop(); throw error; });
}

/** Retro Cores 0.7.0 programs: [id, file name, bytes, env]. Small homebrew-style images, no game code. */
function consoleFixtures(dir) {
    const bios = path.join(dir, 'bios07');
    fs.mkdirSync(bios);
    // Lynx: BS93 homebrew that sets palette entry 0 to green, then loops.
    const lynxCode = Buffer.from('a90f8da0fd80fe', 'hex');
    const lynx = Buffer.concat([Buffer.from([0x80, 0x08, 0x02, 0x00, 0, 10 + lynxCode.length]), Buffer.from('BS93'), lynxCode]);
    // ColecoVision with a stand-in OS-7 that jumps through the cartridge vector; the cartridge sets a blue backdrop.
    const os7 = Buffer.alloc(8192);
    Buffer.from('2a0a80e9', 'hex').copy(os7);
    fs.writeFileSync(path.join(bios, 'colecovision.rom'), os7);
    const col = Buffer.alloc(8192);
    col[0] = 0xaa; col[1] = 0x55; col.writeUInt16LE(0x8024, 10);
    Buffer.from('3e04d3bf3e87d3bf3ec0d3bf3e81d3bf18fe', 'hex').copy(col, 0x24);
    // Atari 5200: 32 KiB cartridge, $BFFD=$FF skips the title; background colour $34, loop.
    const a52 = Buffer.alloc(32768);
    Buffer.from('a9348d0c008d1ac04c0540', 'hex').copy(a52); a52[0x7ffd] = 0xff; a52.writeUInt16LE(0x4000, 0x7ffe);
    // Atari 8-bit XEX at $2000: border colour $34, loop.
    const xcode = Buffer.from('a9348dc8024c0520', 'hex');
    const xex = Buffer.concat([Buffer.from([0xff, 0xff, 0x00, 0x20, xcode.length - 1, 0x20]), xcode, Buffer.from([0xe0, 0x02, 0xe1, 0x02, 0x00, 0x20])]);
    // SuperGrafx: a loop at $E000.
    const sgx = Buffer.alloc(8192, 0xea);
    Buffer.from('4c00e0', 'hex').copy(sgx); Buffer.from('00e000e000e000e000e0', 'hex').copy(sgx, sgx.length - 10);
    // Pokemon mini: a blank cartridge (the free BIOS shows its screen); Vectrex: no header, the BIOS game runs.
    const pm = Buffer.alloc(65536, 0xff);
    pm.write('MN', 0x2100);
    // Mega-CD: a data disc with only the Sega CD system header (ClownMDEmu's HLE BIOS boots it).
    const iso = Buffer.alloc(2048 * 64);
    iso.write('SEGADISCSYSTEM  ', 0); iso.write('SEGA MEGA DRIVE ', 0x100);
    const file = (name, bytes) => { fs.writeFileSync(path.join(dir, name), bytes); return path.join(dir, name); };
    const env = {GS_SYSTEM_DIR: bios, GS_SAVE_DIR: dir};
    return {bios, env, list: [
        ['lynx', 'test.lnx', lynx, env], ['vectrex', 'test.vec', Buffer.alloc(8192, 0xff), env],
        ['pokemini', 'test.min', pm, env], ['coleco', 'test.col', col, env],
        ['a5200', 'test.a52', file('test.a52', a52), env], ['a800', 'test.xex', file('test.xex', xex), env],
        ['sgx', 'test.sgx', file('test.sgx', sgx), env], ['megacd', 'test.iso', file('test.iso', iso), env]]};
}

/** Run a Retro Cores 0.7.0 console through RetroGame for `count` frames: {image, frames, sound, rate}. */
function runConsole(id, name, source, env, count) {
    let game, frames = 0, image = null, sound = false;
    return new Promise((resolve, reject) => {
        const options = {name, env, helper: worker, canRun: () => frames < count, pads: () => [{}, {}],
            onError: message => reject(new Error(message)),
            onFrame: pcm => {
                if (pcm && pcm.left.some(value => value !== 0)) sound = true;
                if (++frames === count) resolve({image, frames, sound, fps: game.frameMs ? 1000 / game.frameMs : 0});
            }};
        game = new RetroGame(id, source, (pixels, w, h) => { image = {pixels, w, h}; }, options);
        game.tick();
    }).then(result => { game.stop(); return result; }, error => { game.stop(); throw error; });
}
/** Node 8 has no assert.rejects. */
function fails(promise, pattern, message) {
    return promise.then(() => assert.fail(message + ': expected an error'), error => assert.ok(pattern.test(error.message), message + ': ' + error.message));
}
function share(image, rgb) {
    let n = 0;
    for (let i = 0; i < image.pixels.length; i += 4)
        if (image.pixels[i] === rgb[0] && image.pixels[i + 1] === rgb[1] && image.pixels[i + 2] === rgb[2]) n++;
    return n / (image.w * image.h);
}

async function test() {
    assert.strictEqual(maxRom('gba'), 32 * 1024 * 1024);
    assert.strictEqual(maxRom('nes'), 8 * 1024 * 1024);
    assert.throws(() => byId.lynx.create(Buffer.alloc(16), () => {}, {name: 'x.lnx', helper: '/nonexistent/mgu-gamestation-retro'}),
        /needs GameStation Retro Cores 0\.7\.0/, 'an older tool without the core: update hint');
    assert.ok(mask({a: true}, 'a26') & 1, 'one Atari fire button');
    assert.strictEqual(mask({rRight: true}, 'vb'), 1 << 15);
    assert.strictEqual(mask({rDown: true}, 'ws'), 1 << 12);
    assert.strictEqual(mask({a: true, start: true}, 'ngp'), 9);
    assert.strictEqual(mask({a: true, b: true, c: true, start: true}, 'md'), 1 | 256 | 2048 | 8, 'BlastEm A/B/C');
    assert.strictEqual(mask({a: true, b: true, l2: true, r: true, l: true}, 'n64'), 1 | 2 | 4096 | 8192 | 4, 'N64 A, B, Z, R, L');
    assert.strictEqual(mask({rUp: true, rDown: true, rLeft: true, rRight: true, up: true}, 'n64'), 0xf00, 'C buttons; D-pad is the stick');
    assert.strictEqual(mask({a: true, b: true}, 'a800'), 1 | 256, 'Atari800: fire is RetroPad B');
    assert.strictEqual(mask({a: true, b: true, c: true, x: true, select: true, y: true}, 'neogeo'), 1 | 256 | 2 | 512 | 4, 'Neo Geo A-D, coin');
    assert.strictEqual(mask({a: true, b: true, c: true, start: true}, 'megacd'), 2 | 1 | 256 | 8, 'ClownMDEmu A/B/C');
    assert.strictEqual(mask({c: true, l: true, select: true, a: true}, 'pokemini'), 1 << 11 | 1 << 10 | 256, 'Pokemon mini C, shake, no power');
    assert.deepStrictEqual(stick({up: true}), [0, -0x7fff, 0, 0]);
    assert.deepStrictEqual(stick({down: true, right: true}), [22937, 22937, 0, 0], 'diagonal inside the octagon');
    const analog = {up: true}; Object.defineProperty(analog, 'axes', {value: [0.5, 0.25]});
    assert.deepStrictEqual(stick(analog), [16384, 8192, 0, 0], 'a controller stick wins over the D-pad');
    // Native NES (FCEUmm): every board without a battery; with a battery only NROM, MMC1 and MMC3 without a trainer.
    const header = (mapper, battery, extra) => {
        const rom = nesBattery(mapper);
        if (!battery) rom[6] &= ~2;
        Object.assign(rom, extra || {});
        return rom;
    };
    assert.ok([0, 2, 3, 5, 7, 9, 66].every(m => nesNative(header(m, false))), 'no battery: native');
    assert.ok([0, 1, 4].every(m => nesNative(header(m, true))) && !nesNative(header(5, true)), 'battery: NROM/MMC1/MMC3 only');
    assert.ok(!nesNative(header(1, true, {6: (1 << 4) | 6})) && nesNative(header(1, false, {6: (1 << 4) | 4})), 'trainer with battery: JavaScript');
    assert.strictEqual(nesMapper(header(4, true, {7: 8, 8: 1})), 260, 'NES 2.0 mapper bits in byte 8');
    assert.strictEqual(nesMapper(header(2, false, {7: 0x44})), 2, 'archaic header: junk in byte 7 ignored');
    if (process.platform === 'linux' && process.arch === 'x64') {
        const uxrom = await play('nes', header(2, false));
        assert.deepStrictEqual([uxrom.image.w, uxrom.image.h], [256, 240]);
        const nes2 = header(4, true, {7: 8, 8: 0, 10: 0x70});
        assert.strictEqual((await play('nes', nes2, Buffer.alloc(8192))).battery.length, 8192);
        console.log('ok: native NES UxROM without battery, NES 2.0 MMC3 with battery RAM');
        for (const mapper of [0, 1, 4]) {
            const bytes = nesBattery(mapper), save = Buffer.alloc(8192);
            save[2] = 0x6a;
            const result = await play('nes', bytes, save);
            assert.deepStrictEqual([result.image.w, result.image.h], [256, 240]);
            assert.strictEqual(result.battery.length, 8192);
            assert.deepStrictEqual(Array.from(result.battery.slice(0, 3)), [0x42, 1, 0x6a],
                'native NES mapper ' + mapper + ' writes battery RAM, receives pad A and reloads untouched legacy bytes');
        }
        const rom = nesBattery(1), init = Buffer.alloc(8);
        init.writeUInt32LE(rom.length, 0);
        init.writeUInt32LE(16, 4);
        const failure = spawnSync(worker, ['nes', 'invalid-save.nes'], {input: Buffer.concat([init, rom, Buffer.alloc(16)])});
        assert.strictEqual(failure.status, 2);
        assert.strictEqual(failure.stdout.length, 0, 'incompatible save is rejected before starting the native game');
        assert.ok(/incompatible battery RAM layout/.test(failure.stderr.toString()));
        console.log('ok: native NES NROM, MMC1 and MMC3, battery RAM, pad input, RGBA, PCM and pause/resume');
    }
    if (process.env.MGU_PS1_TEST_ISO && process.platform === 'linux' && process.arch === 'x64') {
        const ps1 = await play('ps1', process.env.MGU_PS1_TEST_ISO);
        assert.deepStrictEqual([ps1.image.w, ps1.image.h], [320, 240]);
        assert.ok(ps1.image.pixels.some((v, i, p) => i % 4 === 0 && v >= 240 && !p[i + 1] && !p[i + 2]));
        assert.strictEqual(ps1.battery.length, 131072);
        console.log('ok: PlayStation original test ISO, red GPU fill, PCM, memory card and pause/resume');
    }
    const roms = fixtures();
    for (const id of Object.keys(roms)) {
        const bytes = roms[id];
        assert.ok(validRom(id, 'test.' + id, bytes), id);
        assert.ok(!validRom(id, 'test.bin', bytes), id);
        if (process.platform !== 'linux' || process.arch !== 'x64') continue;
        const result = await play(id, bytes);
        if (id === 'gba') {
            assert.strictEqual(result.image.w, 240);
            assert.ok(result.image.pixels.some((v, i) => i % 4 === 0 && v === 255), 'GBA program wrote palette');
            assert.ok(result.battery && result.battery.length === 131072);
        }
        if (id === 'a26') assert.ok(result.sound, 'Atari program wrote TIA sound registers');
        console.log('ok: experimental core ' + id + ', RGBA, PCM, pause/resume');
    }
    if (process.platform !== 'linux' || process.arch !== 'x64') return;

    // Retro Cores 0.7.0: each console starts from its homebrew image; missing BIOS files and bad discs fail cleanly.
    const dir07 = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-retro07-'));
    try {
        const {bios, env, list} = consoleFixtures(dir07);
        const expect = {lynx: [160, 102], vectrex: [330, 410], pokemini: [384, 256], coleco: [256, 192], a5200: [400, 300],
            a800: [400, 300], sgx: [256, 243], megacd: [320, 224]};
        for (const [id, name, source, extra] of list) {
            if (Buffer.isBuffer(source)) assert.ok(validRom(id, name, source), id + ' fixture is a valid image');
            const result = await runConsole(id, name, source, extra, 90);
            assert.deepStrictEqual([result.image.w, result.image.h], expect[id], id + ' picture size');
            if (id === 'lynx') assert.ok(share(result.image, [0, 255, 0]) > 0.9, 'Lynx palette write shows green');
            if (id === 'coleco') assert.ok(share(result.image, [0x52, 0x55, 0xe6]) > 0.9, 'ColecoVision backdrop is dark blue');
            if (id === 'a5200' || id === 'a800') assert.ok(share(result.image, [0x5a, 0x28, 0x00]) > 0.1, id + ' colour register write');
            if (id === 'vectrex') assert.ok(share(result.image, [255, 255, 255]) > 0.01 && result.sound, 'Vectrex BIOS draws vectors with sound');
        }
        await fails(runConsole('coleco', 'test.col', list[3][2], {GS_SYSTEM_DIR: dir07}, 5), /ColecoVision ROM|rejected/,
            'ColecoVision without its BIOS');
        const neo = path.join(dir07, 'test.neo'), chd = path.join(dir07, 'test.chd');
        fs.writeFileSync(neo, Buffer.alloc(4096)); fs.writeFileSync(chd, Buffer.alloc(4096));
        await fails(runConsole('neogeo', 'test.neo', neo, env, 5), /bios|rejected/i, 'Neo Geo without its BIOS');
        await fails(runConsole('pcecd', 'test.chd', chd, env, 5), /CD|rejected/, 'PC Engine CD with a broken CHD');
        assert.strictEqual(rawRun('sgx', 'relative.sgx', Buffer.alloc(0), [0]).status, 2, 'file cores need an absolute path');
        assert.strictEqual(rawRun('megacd', '/x/game.bin', Buffer.alloc(0), [0]).status, 2, 'Mega-CD takes only .chd and .iso');
        fs.readdirSync(bios).forEach(n => fs.unlinkSync(path.join(bios, n)));
        fs.rmdirSync(bios);
        console.log('ok: Retro Cores 0.7.0 Lynx, Vectrex, Pokemon mini, ColecoVision, Atari 5200/800, SuperGrafx, Mega-CD; BIOS and disc errors');
    } finally {
        fs.readdirSync(dir07).forEach(n => fs.unlinkSync(path.join(dir07, n)));
        fs.rmdirSync(dir07);
    }
    // Native SNES (Supafaust), Game Boy (Gambatte) and Mega Drive (BlastEm): each program paints red or black.
    const natives = [['snes', snesFixture(), [256, 224], [255, 0, 0]], ['gb', gbFixture(), [160, 144], [0, 0, 0]],
        ['md', mdFixture(), [256, 224], [255, 0, 0]]];
    for (const [id, bytes, size, rgb] of natives) {
        const kind = id === 'md' ? 'genesis' : id;
        assert.ok(validRom(kind, 'test' + byId[kind].extensions[0], bytes), id + ' fixture is a valid ROM');
        if (!fs.existsSync(path.join(path.dirname(worker), id + '.so'))) continue;
        const result = await play(id, bytes, null, 'test' + byId[kind].extensions[0]);
        assert.deepStrictEqual([result.image.w, result.image.h], size, id);
        const at = (result.image.h >> 1) * result.image.w * 4 + result.image.w * 2;
        assert.deepStrictEqual(Array.from(result.image.pixels.slice(at, at + 3)), rgb, id + ' program output');
        console.log('ok: native ' + id + ' core, picture, PCM and pause/resume');
    }
    // Frames without a picture (request bit 31, 0.6.0): sound only, 0 x 0, in the pipe and with direct video.
    if (fs.existsSync(path.join(path.dirname(worker), 'snes.so'))) {
        const SKIP = 0x80000000, words = [0, SKIP, SKIP | 256, 256];
        const piped = rawRun('snes', 'test.sfc', snesFixture(), words);
        assert.strictEqual(piped.status, 0);
        assert.strictEqual(piped.packets[0].type, 1, 'ready');
        assert.deepStrictEqual(piped.packets.slice(1).map(p => [p.type, p.w, p.h]), [[2, 256, 224], [2, 0, 0], [2, 0, 0], [2, 256, 224]]);
        assert.ok(piped.packets.slice(1).every(p => p.samples > 400), 'every frame keeps its sound');
        const file = '/dev/shm/mgu-video-gstest-' + process.pid + '-skip';
        const direct = rawRun('snes', 'test.sfc', snesFixture(), words, file);
        assert.deepStrictEqual(direct.packets.slice(1).map(p => [p.type, p.w, p.h]), [[3, 768, 672], [3, 0, 0], [3, 0, 0], [3, 768, 672]]);
        assert.ok(!fs.existsSync(file), 'frame file removed');
        console.log('ok: frames without a picture keep their sound, piped and direct');
    }
    // Master System and Game Gear on BlastEm (0.6.0): cropped to the visible 256 x 192 and 160 x 144.
    if (fs.existsSync(path.join(path.dirname(worker), 'md.so'))) {
        const expected = {sms: [[256, 192], 'G0-7 R8-47 G48-55 R56-199 G200-207 R208-247 G248-254 B255-255'],
            gg: [[160, 144], 'G0-7 R8-151 G152-159']};
        for (const kind of ['sms', 'gg']) {
            const rom = sega8Fixture(kind === 'gg');
            assert.ok(validRom(kind, 'test.' + kind, rom), kind + ' fixture is a valid ROM');
            const result = await play('md', rom, null, 'test.' + kind);
            assert.deepStrictEqual([result.image.w, result.image.h], expected[kind][0], kind + ' picture size');
            for (const y of [0, result.image.h >> 1, result.image.h - 1]) assert.strictEqual(runs(result.image, y), expected[kind][1], kind + ' row ' + y);
            const pic = await playDirect('md', rom, {name: 'test.' + kind});
            assert.deepStrictEqual([pic.video.w, pic.video.h], expected[kind][0].map(n => n * 4), kind + ' enlarged four times');
            // Pure red: V is 255 (before 0.6.0 it overflowed to 0, and red showed as green).
            const mid = (pic.video.h >> 2) * (pic.video.w >> 1) + (pic.video.w >> 2);
            assert.deepStrictEqual([pic.y[(pic.video.h >> 1) * pic.video.w + (pic.video.w >> 1)], pic.u[mid], pic.v[mid]], [76, 85, 255], kind + ' red in I420');
            const native = byId[kind].create(rom, () => {}, {canRun: () => false, helper: worker, name: 'test.' + kind,
                pads: () => [{}, {}], onFrame() {}, onError() {}});
            assert.ok(native.asynchronous && native.id === 'md' && native.pad === kind, kind + ' runs natively on BlastEm');
            native.stop();
        }
        console.log('ok: Master System and Game Gear on BlastEm, cropped to the visible area, pure red in I420');
    }
    const preferred = byId.snes.create(snesFixture(), () => {}, {canRun: () => false, helper: worker, name: 'test.sfc',
        pads: () => [{}, {}], onFrame() {}, onError() {}});
    assert.strictEqual(preferred.asynchronous, fs.existsSync(path.join(path.dirname(worker), 'snes.so')), 'native SNES preferred');
    if (preferred.stop) preferred.stop();
    assert.ok(byId.snes.create(snesFixture(), () => {}, {preferJs: true, canRun: () => false}).asynchronous !== true, 'JS fallback');
    // Nintendo 64: ParaLLEl N64 with the software RDP; the cartridge is mapped from disk.
    const n64 = n64Fixture();
    assert.ok(validN64Header(n64, n64.length) && !validN64Header(n64.slice(0, 0x1000), 0x1000));
    if (fs.existsSync(path.join(path.dirname(worker), 'n64.so'))) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-n64-'));
        const rom = path.join(dir, 'GS_Test.z64');
        fs.writeFileSync(rom, n64);
        try {
            const pic = await playDirect('n64', rom, {name: 'GS_Test.z64', pads: () => [{up: true, a: true}, {}]});
            assert.strictEqual(pic.painted, 0);
            assert.deepStrictEqual([pic.video.w, pic.video.h], [960, 712], 'N64 320x237 enlarged three times');
            const mid = pic.y[(pic.video.h >> 1) * pic.video.w + (pic.video.w >> 1)];
            assert.ok(mid >= 70 && mid <= 80, 'red framebuffer through the VI (luma ' + mid + ')');
            assert.ok(pic.removed);
            console.log('ok: Nintendo 64 ParaLLEl N64, software RDP, mapped cartridge, analog request, direct video');
        } finally {
            fs.readdirSync(dir).forEach(n => fs.unlinkSync(path.join(dir, n)));
            fs.rmdirSync(dir);
        }
    }
    // Direct video: GBA 240 x 160 enlarged 4x into an I420 ring the renderer reads itself.
    const gba = await playDirect('gba', roms.gba);
    assert.strictEqual(gba.painted, 0, 'no RGBA through Node');
    assert.deepStrictEqual([gba.video.w, gba.video.h], [960, 640]);
    assert.deepStrictEqual(gba.head.slice(0, 4), [0x4656474d, 1, 960, 640]);
    // The video thread may still be converting the newest frame when the app reads the ring.
    assert.ok(gba.head[4] >= 20 && gba.head[6] === 3 && gba.head[8] === 1, 'sequence, 3 slots, full range');
    assert.ok(gba.removed, 'frame file removed on quit');
    console.log('ok: direct video GBA 960x640 I420 ring, no pixels through the app');
    // Nintendo DS: melonDS (JIT, FreeBIOS, direct boot) with the touch request and both layouts.
    const nds = ndsFixture();
    assert.ok(validNdsHeader(nds.slice(0, 0x200), nds.length));
    const broken = Buffer.from(nds); broken[0x20] ^= 1;
    assert.ok(!validNdsHeader(broken.slice(0, 0x200), broken.length), 'header CRC checked');
    if (!fs.existsSync(path.join(path.dirname(worker), 'nds.so'))) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-nds-'));
    const rom = path.join(dir, 'GS_Test.nds');
    fs.writeFileSync(rom, nds);
    try {
        for (const [layout, size] of [['Left/Right', [1536, 576]], ['Top/Bottom', [512, 768]]]) {
            let touched = 0;
            const ds = await playDirect('nds', rom, {name: 'GS_Test.nds', pointer: () => { touched++; return {x: 0.75, y: 0.5, down: true}; },
                env: {GS_SAVE_DIR: dir, GS_SYSTEM_DIR: dir, GS_NDS_LAYOUT: layout}});
            assert.deepStrictEqual([ds.video.w, ds.video.h], size, layout);
            assert.ok(touched >= 30, 'touch state sent with every frame');
            const top = ds.y.slice(0, size[0] / (layout === 'Left/Right' ? 2 : 1));
            assert.ok(new Set(top).size > 8, 'top screen shows the gradient');
            assert.ok(ds.removed, 'DS helper exits on its own and removes its frame file');
        }
        console.log('ok: Nintendo DS melonDS, side-by-side 1536x576 and stacked 512x768 direct video, touch input');
    } finally {
        fs.readdirSync(dir).forEach(n => fs.unlinkSync(path.join(dir, n)));
        fs.rmdirSync(dir);
    }
}

if (require.main === module) test().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = {fixtures, consoleFixtures, nesBattery, play, ndsFixture, playDirect, gbFixture, snesFixture, mdFixture, n64Fixture, sega8Fixture, rawRun};
