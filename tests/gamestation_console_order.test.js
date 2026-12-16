'use strict';
// GameStation 0.15.0: freely arranged console cards (console-order.json) and the bundled console pictures.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const APP = path.join(__dirname, '../apps/mgu_gamestation');
const order = require(path.join(APP, 'console_order'));
const {art, credits} = require(path.join(APP, 'console_art'));
const {PLATFORMS} = require(path.join(APP, 'ui'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-order-'));
try {
    const known = ['nes', 'snes', 'gb', 'gba'];
    assert.strictEqual(order.load(dir, known), null, 'no file: default order');
    const cs = known.map((id, index) => ({id, index, count: [0, 3, 0, 1][index]}));
    assert.deepStrictEqual(order.sort(cs, null).map(c => c.id), ['snes', 'gba', 'nes', 'gb'], 'default: consoles with games first');
    assert.deepStrictEqual(order.sort(cs, ['gb', 'nes']).map(c => c.id), ['gb', 'nes', 'snes', 'gba'], 'arranged, unknown last');
    const shown = ['snes', 'gba', 'nes', 'gb'];
    assert.deepStrictEqual(order.move(shown, 'nes', -1), ['snes', 'nes', 'gba', 'gb']);
    assert.deepStrictEqual(order.move(shown, 'nes', 1), ['snes', 'gba', 'gb', 'nes']);
    assert.deepStrictEqual(order.move(shown, 'snes', -1), shown, 'first stays first');
    assert.deepStrictEqual(order.move(shown, 'gb', 1), shown, 'last stays last');
    assert.deepStrictEqual(order.move(shown, 'n64', 1), shown, 'unknown id ignored');
    order.save(dir, ['gb', 'nes', 'gb', 'n64']);
    assert.deepStrictEqual(order.load(dir, known), ['gb', 'nes'], 'duplicates and removed consoles dropped');
    fs.writeFileSync(path.join(dir, order.FILE), '{broken');
    assert.strictEqual(order.load(dir, known), null, 'broken file: default order');
    order.save(dir, null);
    assert.ok(!fs.existsSync(path.join(dir, order.FILE)), 'reset removes the file');
    order.save(dir, null);
} finally {
    fs.rmSync ? fs.rmSync(dir, {recursive: true, force: true}) : fs.rmdirSync(dir, {recursive: true});
}

// Pictures: small RGBA PNGs for known consoles, each with a public-domain credit.
const ids = PLATFORMS.map(p => p.id);
Object.keys(art).forEach(k => {
    const a = art[k], png = Buffer.from(a.png, 'base64');
    assert.ok(ids.indexOf(k) >= 0, k + ' is a console');
    assert.ok(png.slice(1, 4).toString() === 'PNG', k + ' is a PNG');
    assert.strictEqual(png.readUInt32BE(16), a.w); assert.strictEqual(png.readUInt32BE(20), a.h);
    assert.ok(a.w <= 320 && a.h <= 320, k + ' fits the renderer limit');
    assert.strictEqual(png[25], 6, k + ' RGBA (transparent background)');
    assert.strictEqual(png[28], 0, k + ' not interlaced');
    const c = credits.find(x => x.console === k);
    assert.ok(c && /^(Public domain|CC0 1\.0)/.test(c.license) && /^https:\/\/commons\.wikimedia\.org\/wiki\/File:/.test(c.page), k + ' credited');
});
console.log('ok: console order (default, arranged, move, persist, reset) and ' + Object.keys(art).length + ' console pictures');
