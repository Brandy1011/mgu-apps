'use strict';

const fs = require('fs');
const path = require('path');

const DIRECTIONS = ['up', 'down', 'left', 'right'];
const STANDARD = DIRECTIONS.concat(['a', 'b', 'select', 'start']);
const HEX_KEYS = Array.from({length: 16}, (_, i) => 'k' + i.toString(16));
const MAX_ROM = 8 * 1024 * 1024;
const SECOND_PAD = ['rUp', 'rDown', 'rLeft', 'rRight'];

const LIBRETRO_CORES = {
    gba: 'gpSP 5819380', a26: 'Stella 2014 7d1361e', a78: 'ProSystem 8a88014', pce: 'Beetle PCE Fast 4cf066e',
    vb: 'Beetle VB d5ae54c', ws: 'Beetle WonderSwan 4b01295', ngp: 'Beetle NGP a50d5ac', ps1: 'PCSX ReARMed 0f544ce',
    nds: 'melonDS 4081e83', n64: 'ParaLLEl N64 df52ac4 (Angrylion)',
    sgx: 'Beetle SuperGrafx 9c11dcd', pcecd: 'Beetle SuperGrafx 9c11dcd (CD)', lynx: 'Handy bc55d46',
    coleco: 'Gearcoleco f5b3014', vectrex: 'vecx dccff54', a5200: 'Atari800 05debff', a800: 'Atari800 05debff',
    pokemini: 'PokeMini 132111b', neogeo: 'Geolith b165a0d', neocd: 'Geolith b165a0d (CD)', megacd: 'ClownMDEmu a4e557c',
};
// GameStation Retro Cores 0.7.0: the library each newer console runs on. A Store tool before 0.7.0 has none of them.
const CORE_FILES = {sgx: 'sgx.so', pcecd: 'sgx.so', lynx: 'lynx.so', coleco: 'coleco.so', vectrex: 'vectrex.so',
    a5200: 'a800.so', a800: 'a800.so', pokemini: 'pokemini.so', neogeo: 'neogeo.so', neocd: 'neogeo.so', megacd: 'megacd.so'};
const RETRO_TOOL = 'GameStation Retro Cores 0.7.0';
// Native cores tried before the bundled JavaScript ones (GameStation Retro Cores 0.5.0; Master System and
// Game Gear through BlastEm with Retro Cores 0.6.0, which crops their picture to the visible area).
const NATIVE_FIRST = {snes: ['snes', 'Supafaust 642d1d1'], gb: ['gb', 'Gambatte b14881d'], genesis: ['md', 'BlastEm b910633'],
    sms: ['md', 'BlastEm b910633'], gg: ['md', 'BlastEm b910633']};
const SEGA_8BIT = ['sms', 'gg'];

function native(id, short, title, extensions, players, buttons, validate, options) {
    return Object.assign({id, core: LIBRETRO_CORES[id] + ' / Native', short, title, tag: short, extensions, players, buttons, validate,
        create: (bytes, paint, opts) => {
            const retro = require('./retro_core');
            // A console of Retro Cores 0.7.0 with an older tool installed: say what to update instead of a core error.
            const core = CORE_FILES[id] ? {coreFile: CORE_FILES[id], coreMissing: 'this console needs ' + RETRO_TOOL + ' or later from the MGU Store'} : {};
            return new retro.RetroGame(id, bytes, paint, Object.assign(core, opts));
        },
        audio: 'stereo', experimental: true}, options);
}

/** CHD v5 header (MAME's chdman createcd): the single-file form of a disc with audio tracks. */
function chdHeader(header, size) {
    return header.length >= 16 && size > 124 && header.toString('ascii', 0, 8) === 'MComprHD' &&
        header.readUInt32BE(8) === 124 && header.readUInt32BE(12) === 5;
}
/** A 2048-byte-sector ISO whose first sector starts with `text` (Mega-CD: SEGADISCSYSTEM). */
function isoHeader(header, size, text) {
    return size % 2048 === 0 && size >= 2048 * 16 && header.toString('ascii', 0, text.length) === text;
}
// File checks of the 0.7.0 disc consoles (header = the first 16 bytes; size of the whole file).
const DISC_CHECKS = {
    pcecd: {check: chdHeader, message: 'Use a PC Engine CD image as CHD (chdman createcd from your own disc).'},
    neocd: {check: chdHeader, message: 'Use a Neo Geo CD image as CHD (chdman createcd from your own disc).'},
    megacd: {check: (h, size) => chdHeader(h, size) || isoHeader(h, size, 'SEGADISCSYSTEM'),
        message: 'Use a Mega-CD image as CHD, or an ISO of a data-only disc.'},
    neogeo: {check: (h, size) => h.length >= 4 && h.toString('ascii', 0, 3) === 'NEO' && h[3] === 1 && size > 4096,
        message: 'Use a Neo Geo cartridge in the .neo format (convert a MAME set with neobuilder or lithogen).'},
};

/** Lynx: an LNX file, a BS93 homebrew program, or a headerless 128/256/512 KiB cartridge. */
function validLynx(bytes) {
    if (bytes.length < 16 || bytes.length > 1024 * 1024 + 64) return false;
    return bytes.toString('ascii', 0, 4) === 'LYNX' || bytes.toString('ascii', 6, 10) === 'BS93' ||
        [128, 256, 512].includes(bytes.length / 1024);
}
/** ColecoVision: the OS-7 header (AA 55 shows the title screen, 55 AA skips it); MegaCarts keep theirs at the end. */
function validColeco(bytes) {
    if (bytes.length < 2048 || bytes.length > 1024 * 1024) return false;
    const head = bytes.readUInt16BE(0);
    return head === 0xaa55 || head === 0x55aa || bytes.length > 32768;
}
/** Atari 8-bit: a binary load file (FF FF), an ATR disk (96 02) or a CART file. */
function validAtari8(bytes, name) {
    const ext = String(name || '').toLowerCase().slice(-4);
    if (ext === '.xex') return bytes.length > 6 && bytes[0] === 0xff && bytes[1] === 0xff;
    if (ext === '.atr') return bytes.length > 16 && bytes[0] === 0x96 && bytes[1] === 0x02;
    if (ext === '.car') return bytes.length > 16 && bytes.toString('ascii', 0, 4) === 'CART';
    return false;
}

/** iNES / NES 2.0 mapper number (an "archaic" header keeps only the low nibble: its bytes 7-15 are often junk). */
function nesMapper(bytes) {
    const format = bytes[7] & 12;
    return (bytes[6] >> 4) | (format === 4 ? 0 : bytes[7] & 0xf0) | (format === 8 ? (bytes[8] & 15) << 8 : 0);
}

/** Whether the native NES core (FCEUmm) runs this cartridge. Every board without a battery does; a battery is
 * shared with the JavaScript core as one 8 KiB file, so only NROM, MMC1 and MMC3 boards without a trainer
 * keep it. The helper still refuses a battery RAM of another size, and the app then falls back to JavaScript. */
function nesNative(bytes) {
    if (bytes.length < 16) return false;
    return !(bytes[6] & 2) || (!(bytes[6] & 4) && [0, 1, 4].includes(nesMapper(bytes)));
}

function createNes(bytes, paint, options) {
    const opts = options || {};
    if (!opts.preferJs && opts.canRun && process.platform === 'linux' && process.arch === 'x64' && nesNative(bytes)) {
        const retro = require('./retro_core');
        const helper = opts.helper || retro.HELPER;
        try {
            fs.accessSync(helper, fs.constants.X_OK);
            fs.accessSync(path.join(path.dirname(helper), 'nes.so'), fs.constants.R_OK);
            return new retro.RetroGame('nes', bytes, paint, opts);
        } catch (_) { /* optional native component absent or unavailable */ }
    }
    return new (require('./nes_core').NesGame)(bytes, paint, opts);
}

/** The native core for snes/gb/genesis/sms/gg when the Retro Cores tool has it, else the JavaScript core. */
function preferNative(kind, js) {
    return (bytes, paint, options) => {
        const opts = options || {}, native = NATIVE_FIRST[kind][0], sega = SEGA_8BIT.includes(kind);
        if (!opts.preferJs && opts.canRun && process.platform === 'linux' && process.arch === 'x64') {
            const retro = require('./retro_core');
            const helper = opts.helper || retro.HELPER;
            try {
                fs.accessSync(helper, fs.constants.X_OK);
                fs.accessSync(path.join(path.dirname(helper), native + '.so'), fs.constants.R_OK);
                // Master System / Game Gear: BlastEm tells them apart by the name's extension; its pad buttons
                // are mapped for the Sega 8-bit pads, and a copier header goes.
                if (sega && !retro.helperCapabilities(helper).includes('md-sms-gg')) throw new Error('Retro Cores before 0.6.1 show no cropped SMS/GG picture');
                const rom = sega && bytes.length % 8192 === 512 ? bytes.subarray(512) : bytes;
                return new retro.RetroGame(native, rom, paint, sega ? Object.assign({}, opts, {pad: kind}) : opts);
            } catch (_) { /* optional native component absent or unavailable */ }
        }
        return js(bytes, paint, opts);
    };
}

/** N64 cartridge header in any of the three byte orders (.z64 big endian, .v64 byte-swapped, .n64 little endian). */
function validN64Header(header, size) {
    if (header.length < 0x40 || size < 0x101000 || size > 64 * 1024 * 1024) return false;
    const magic = header.readUInt32BE(0);
    return magic === 0x80371240 || magic === 0x37804012 || magic === 0x40123780;
}

const platforms = [
    {id: 'nes', core: 'nes-js / JS (vendored)', short: 'NES', title: 'Nintendo', tag: 'NES', extensions: ['.nes'],
        create: createNes, players: 2, buttons: STANDARD,
        video: [256, 240], audio: 'mono', battery: true,
        validate: validNes},
    {id: 'snes', core: 'jssnes / JS (vendored)', nativeCore: NATIVE_FIRST.snes[1] + ' / Native', short: 'SNES', title: 'Super Nintendo', tag: 'SNES', extensions: ['.sfc', '.smc'],
        create: preferNative('snes', (...args) => new (require('./snes_core').SnesGame)(...args)), players: 2,
        buttons: STANDARD.concat(['x', 'y', 'l', 'r']), video: [512, 208], audio: 'stereo', battery: true,
        validate: bytes => bytes.length >= 0x8000 && [0, 512].includes(bytes.length % 1024)},
    {id: 'gb', core: 'Serverboy / JS (vendored)', nativeCore: NATIVE_FIRST.gb[1] + ' / Native', short: 'GAME BOY', title: 'Game Boy / Color', tag: 'GB', extensions: ['.gb', '.gbc'],
        create: preferNative('gb', (...args) => new (require('./gb_core').GameBoyGame)(...args)), players: 1, buttons: STANDARD,
        video: [160, 144], audio: 'stereo', battery: true, validate: bytes => bytes.length >= 0x8000 && bytes.length % 0x4000 === 0},
    {id: 'chip8', core: 'CHIP-8 / JS (built-in)', short: 'CHIP-8', title: 'CHIP-8 / Super-CHIP', tag: 'CH8', extensions: ['.ch8', '.sc8'],
        create: (...args) => new (require('./chip8_core').Chip8Game)(...args), players: 1,
        buttons: HEX_KEYS, video: [128, 64], audio: 'mono', states: true,
        validate: bytes => bytes.length >= 2 && bytes.length <= 3584},
    {id: 'sms', core: 'jsmoo Sega / JS (vendored)', nativeCore: NATIVE_FIRST.sms[1] + ' / Native', short: 'MASTER SYSTEM', title: 'Sega Master System', tag: 'SMS', extensions: ['.sms'],
        create: preferNative('sms', (...args) => new (require('./sega_core').SegaGame)(...args)), players: 2,
        buttons: DIRECTIONS.concat(['a', 'b', 'start']), video: [256, 240], audio: 'mono',
        experimental: true, validate: bytes => validSega(bytes, [3, 4])},
    {id: 'gg', core: 'jsmoo Sega / JS (vendored)', nativeCore: NATIVE_FIRST.gg[1] + ' / Native', short: 'GAME GEAR', title: 'Sega Game Gear', tag: 'GG', extensions: ['.gg'],
        create: preferNative('gg', (...args) => new (require('./sega_core').SegaGame)(...args)), players: 1,
        buttons: DIRECTIONS.concat(['a', 'b', 'start']), video: [160, 144], audio: 'stereo',
        experimental: true, validate: bytes => validSega(bytes, [5, 6, 7])},
    {id: 'genesis', core: 'mdcore 0.1.0 / Wasm', nativeCore: NATIVE_FIRST.genesis[1] + ' / Native', short: 'MEGA DRIVE', title: 'Sega Mega Drive / Genesis', tag: 'MD', extensions: ['.md', '.gen'],
        create: preferNative('genesis', (...args) => new (require('./genesis_core').GenesisGame)(...args)), players: 2,
        buttons: DIRECTIONS.concat(['a', 'b', 'c', 'start']), video: [320, 240], audio: 'stereo', battery: true,
        experimental: true, validate: bytes => bytes.length >= 0x200 && bytes.length % 2 === 0 &&
            /^SEGA (MEGA DRIVE|GENESIS)/.test(bytes.toString('ascii', 0x100, 0x110))},
    native('gba', 'GBA', 'Game Boy Advance', ['.gba'], 1, STANDARD.concat(['l', 'r']),
        bytes => bytes.length >= 192 && bytes[0xb2] === 0x96, {battery: true, maxRom: 32 * 1024 * 1024}),
    native('a26', 'ATARI 2600', 'Atari 2600', ['.a26'], 2, DIRECTIONS.concat(['a', 'select', 'start']),
        bytes => bytes.length >= 1024 && bytes.length <= 1024 * 128 && bytes.length % 256 === 0, {tag: '2600'}),
    native('a78', 'ATARI 7800', 'Atari 7800', ['.a78'], 2, STANDARD.concat(['x']),
        bytes => bytes.length >= 128 + 4096 && bytes.toString('ascii', 1, 10) === 'ATARI7800' &&
            bytes.readUInt32BE(49) === bytes.length - 128, {tag: '7800'}),
    native('pce', 'PC ENGINE', 'PC Engine / TurboGrafx-16', ['.pce'], 2, STANDARD,
        bytes => bytes.length >= 8192 && [0, 512].includes(bytes.length % 8192), {battery: true, tag: 'PCE'}),
    native('vb', 'VIRTUAL BOY', 'Virtual Boy', ['.vb'], 1, STANDARD.concat(['l', 'r'], SECOND_PAD),
        bytes => bytes.length >= 256 && (bytes.length & (bytes.length - 1)) === 0, {battery: true, tag: 'VB'}),
    native('ws', 'WONDERSWAN', 'WonderSwan / Color', ['.ws', '.wsc'], 1,
        DIRECTIONS.concat(['a', 'b', 'start'], SECOND_PAD),
        bytes => bytes.length >= 65536 && bytes.length % 8192 === 0, {battery: true, tag: 'WS'}),
    native('ngp', 'NEO GEO POCKET', 'Neo Geo Pocket / Color', ['.ngp', '.ngc'], 1,
        DIRECTIONS.concat(['a', 'b', 'start']),
        bytes => bytes.length >= 32768 && bytes.toString('ascii', 0, 28).includes('SNK CORPORATION'), {tag: 'NGP'}),
    native('ps1', 'PLAYSTATION', 'PlayStation', ['.chd', '.iso'], 2,
        STANDARD.concat(['x', 'y', 'l', 'r', 'l2', 'r2']), null,
        {tag: 'PS1', battery: true, disc: true, maxRom: 800 * 1024 * 1024}),
    // DS cartridges are streamed to disk like discs and mapped by the helper (no copy through Node).
    // The core keeps its own cartridge save file; touch comes from the screen or a phone.
    native('nds', 'NINTENDO DS', 'Nintendo DS', ['.nds'], 1, STANDARD.concat(['x', 'y', 'l', 'r']), null,
        {tag: 'NDS', disc: true, touch: true, direct: true, coreSaves: true, maxRom: 512 * 1024 * 1024}),
    // N64: software RDP (no GPU). Mapped from disk like a DS cartridge; the stick comes from a
    // controller's analog stick or the D-pad, C buttons from the right stick or the second pad.
    native('n64', 'NINTENDO 64', 'Nintendo 64', ['.z64', '.n64', '.v64'], 2,
        DIRECTIONS.concat(['a', 'b', 'start', 'l', 'r', 'l2'], SECOND_PAD), null,
        {tag: 'N64', disc: true, battery: true, analog: true, overloadRatio: 4, maxRom: 64 * 1024 * 1024}),
    // Retro Cores 0.7.0. `file`: the core opens the stored file itself (no copy through the pipe).
    // `bios`: files in data/bios/<console>; each group in `required` needs one of its names.
    native('sgx', 'SUPERGRAFX', 'PC Engine SuperGrafx', ['.sgx'], 2, STANDARD,
        bytes => bytes.length >= 8192 && [0, 512].includes(bytes.length % 8192), {battery: true, file: true, tag: 'SGX'}),
    native('pcecd', 'PC ENGINE CD', 'PC Engine CD / TurboGrafx-CD', ['.chd'], 2, STANDARD, null,
        {tag: 'PCE CD', battery: true, disc: true, maxRom: 800 * 1024 * 1024,
            bios: {files: {'syscard3.pce': {sizes: [262144, 262656]}}, required: [['syscard3.pce']]}}),
    native('lynx', 'LYNX', 'Atari Lynx', ['.lnx'], 1, DIRECTIONS.concat(['a', 'b', 'l', 'r', 'start']), validLynx,
        {tag: 'LYNX', coreSaves: true, bios: {files: {'lynxboot.img': {sizes: [512]}}, required: []}}),
    native('coleco', 'COLECOVISION', 'ColecoVision', ['.col'], 2, STANDARD.concat(['x', 'y', 'l', 'r']), validColeco,
        {tag: 'CV', battery: true, bios: {files: {'colecovision.rom': {sizes: [8192]}}, required: [['colecovision.rom']]}}),
    native('vectrex', 'VECTREX', 'Vectrex', ['.vec'], 2, DIRECTIONS.concat(['a', 'b', 'x', 'y']),
        bytes => bytes.length >= 32 && bytes.length <= 64 * 1024, {tag: 'VEC'}),
    native('a5200', 'ATARI 5200', 'Atari 5200', ['.a52'], 2, STANDARD.concat(['x', 'y', 'l', 'r']),
        bytes => bytes.length >= 2048 && bytes.length <= 1024 * 1024 && bytes.length % 1024 === 0, {tag: '5200', file: true}),
    native('a800', 'ATARI 800 XL', 'Atari 400/800/XL/XE', ['.xex', '.atr', '.car'], 2, STANDARD.concat(['l']), validAtari8,
        {tag: 'A8', file: true}),
    native('pokemini', 'POKEMON MINI', 'Pokemon mini', ['.min'], 1, DIRECTIONS.concat(['a', 'b', 'c', 'l']),
        bytes => bytes.length >= 0x2200 && bytes.length <= 2 * 1024 * 1024, {tag: 'PM', coreSaves: true,
            bios: {files: {'bios.min': {sizes: [4096]}}, required: []}}),
    native('neogeo', 'NEO GEO', 'Neo Geo AES / MVS', ['.neo'], 2, DIRECTIONS.concat(['a', 'b', 'c', 'x', 'select', 'start']), null,
        {tag: 'NEO', disc: true, coreSaves: true, maxRom: 256 * 1024 * 1024,
            bios: {files: {'aes.zip': {zip: true}, 'neogeo.zip': {zip: true}}, required: [['aes.zip', 'neogeo.zip']]}}),
    native('neocd', 'NEO GEO CD', 'Neo Geo CD', ['.chd'], 2, DIRECTIONS.concat(['a', 'b', 'c', 'x', 'select', 'start']), null,
        {tag: 'NGCD', disc: true, coreSaves: true, maxRom: 800 * 1024 * 1024,
            bios: {files: {'neocdz.zip': {zip: true}}, required: [['neocdz.zip']]}}),
    native('megacd', 'MEGA-CD', 'Sega Mega-CD / Sega CD', ['.chd', '.iso'], 2, DIRECTIONS.concat(['a', 'b', 'c', 'start']), null,
        {tag: 'MCD', disc: true, coreSaves: true, maxRom: 800 * 1024 * 1024}),
];
// Optional Nintendo DS firmware (melonDS uses FreeBIOS without it).
platforms.find(p => p.id === 'nds').bios = {files: {'bios7.bin': {sizes: [16384]}, 'bios9.bin': {sizes: [4096]},
    'firmware.bin': {sizes: [131072, 262144, 524288]}}, required: []};

/** The console a BIOS file name belongs to (names are unique across consoles), or null. */
function biosConsole(name) {
    const lower = String(name || '').toLowerCase();
    const spec = platforms.find(p => p.bios && Object.prototype.hasOwnProperty.call(p.bios.files, lower));
    return spec ? spec.id : null;
}
/** Whether `bytes` can be the BIOS file `name` of `kind` (its size, or a zip archive). */
function validBios(kind, name, bytes) {
    const spec = byId[kind], rule = spec && spec.bios && spec.bios.files[String(name).toLowerCase()];
    if (!rule || !Buffer.isBuffer(bytes)) return false;
    if (rule.zip) return bytes.length > 22 && bytes.length <= 8 * 1024 * 1024 && bytes.readUInt32LE(0) === 0x04034b50;
    return rule.sizes.includes(bytes.length);
}

/** CRC-16 (MODBUS) over the first 0x15E header bytes, stored at 0x15E: checks a DS cartridge image. */
function ndsHeaderCrc(header) {
    let crc = 0xffff;
    for (let i = 0; i < 0x15e; i++) {
        crc ^= header[i];
        for (let b = 0; b < 8; b++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
    return crc;
}
function validNdsHeader(header, size) {
    return header.length >= 0x200 && size >= 0x200 && ndsHeaderCrc(header) === header.readUInt16LE(0x15e) &&
        header.readUInt32LE(0x20) >= 0x200 && header.readUInt32LE(0x20) < size;
}

function validNes(bytes) {
    if (bytes.length < 16 || bytes.toString('binary', 0, 4) !== 'NES\x1a' || !bytes[4]) return false;
    const trainer = bytes[6] & 4 ? 512 : 0;
    return bytes.length >= 16 + trainer + bytes[4] * 16384 + bytes[5] * 8192;
}

// Accept the ordinary Sega ROM header, optionally preceded by a 512-byte copier header.
function validSega(bytes, systems) {
    const skip = bytes.length % 8192 === 512 ? 512 : 0;
    const size = bytes.length - skip;
    return size >= 8192 && size <= 1024 * 1024 && size % 8192 === 0 &&
        [0x7ff0, 0x3ff0, 0x1ff0].some(offset => offset + 16 <= size &&
            bytes.toString('ascii', skip + offset, skip + offset + 8) === 'TMR SEGA' &&
            systems.includes(bytes[skip + offset + 15] >> 4));
}

const byId = Object.create(null);
const extensions = Object.create(null);
platforms.forEach(spec => {
    byId[spec.id] = spec;
    if (spec.extensions.length) extensions[spec.id] = spec.extensions;
});
const consoles = Object.keys(extensions);

/** Every console whose extensions fit the name (.chd and .iso fit several). */
function candidates(name) {
    const lower = String(name).toLowerCase();
    return consoles.filter(id => extensions[id].some(ext => lower.endsWith(ext)));
}
function detect(name) {
    const matches = candidates(name);
    return matches.length === 1 ? matches[0] : null;
}
/** Whether the name has one of the console's extensions. */
function fits(kind, name) { return !!extensions[kind] && candidates(name).includes(kind); }

function maxRom(kind) { return byId[kind] && byId[kind].maxRom || MAX_ROM; }

function validRom(kind, name, bytes) {
    return !!(byId[kind] && byId[kind].validate && fits(kind, name) && Buffer.isBuffer(bytes) &&
        bytes.length <= maxRom(kind) && byId[kind].validate(bytes, name));
}

module.exports = {platforms, byId, consoles, extensions, detect, candidates, fits, validRom, maxRom, MAX_ROM, validNdsHeader, ndsHeaderCrc,
    validN64Header, NATIVE_FIRST, nesNative, nesMapper, CORE_FILES, RETRO_TOOL, DISC_CHECKS, chdHeader, biosConsole, validBios};
