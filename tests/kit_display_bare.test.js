'use strict';
// kit/runtime/display.js bare(on): the app's page on the whole screen (GameStation's absolute fullscreen).
const assert = require('assert');
const path = require('path');
const KIT = path.join(__dirname, '..', 'kit', 'runtime');
const { Display, HMI } = require(path.join(KIT, 'display'));

const noop = () => {};
const spec = { id: 'bare_test', title: 'Bare', screens: [{ name: 'MAIN', kind: 'canvas', title: 'Bare',
    buttons: [['BTN_ACTION', 'Play'], ['BTN_SETTINGS', 'Settings']] }] };
const settings = { get: (k) => (k === 'layout' ? 'full' : undefined), onChange: noop };
const ui = { onVisible: noop, isVisible: (n) => n === 'MAIN', visible: noop, onClick: noop };
const theme = () => ({ bg: '#000000', text: '#ffffff', dim: '#888888', accent: '#3399ff' });
process.env.MGU_RENDERER = 'software';
const display = new Display(ui, { info: noop, warn: noop, error: noop }, spec, settings, theme);
delete process.env.MGU_RENDERER;
const claims = [], places = [];
display.gpu = { screen: { w: HMI.screen.w, h: HMI.screen.h }, ready: true, touch: true, native: true, visible: true,
    place: (pl) => places.push(Object.assign({}, pl)), grab: noop, claim: (r) => claims.push(r), frame: noop };
display._place();
const normal = display.place;
assert.ok(normal.full && !normal.bare && normal.ox > 0 && normal.oy > 0, 'full layout keeps the HMI column and header');



display.bare(true);
const pl = display.place;
assert.deepStrictEqual([pl.bare, pl.x, pl.y, pl.w, pl.h, pl.ox, pl.oy, pl.scale, pl.extra], [true, 0, 0, 1920, 720, 0, 0, 1.2, 80],
    'the 1600 px page scaled to the whole 1920 x 720 screen');
assert.strictEqual(display.headH(), 0);
assert.strictEqual(display.barH(), 0);
const r = display.canvas(1600, 520);
assert.strictEqual(r.chrome, null, 'no header is composed over the page');
assert.strictEqual(r.extra, 80, 'the page reaches the bottom edge');
r.fillRect(0, 0, 1600, 600, '#123456');
r.target(0, 0, 1600, 600, noop, 'ALL', 0);
display.present('MAIN_GFX', r, () => Promise.resolve());
const claim = claims[claims.length - 1];
assert.deepStrictEqual(claim.map((q) => [q.x, q.y, q.w, q.h]), [[0, 0, 1600, 600]], 'the whole surface is claimed (back column and status corner too)');
assert.deepStrictEqual(display._ring().map((p) => p.k), ['tgt:ALL'], 'the knob walks only the page: no tabs, no bar');

display.bare(false);
assert.ok(!display.place.bare && display.place.ox === normal.ox && display.place.scale === normal.scale, 'back to the normal placement');
assert.strictEqual(display.headH(), 80);
assert.ok(display.canvas(1600, 520).chrome, 'the header comes back');
clearInterval(display.keepTimer);
console.log('ok: kit display bare(): whole-screen placement, claims and knob ring, and back');
