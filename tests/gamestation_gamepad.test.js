'use strict';

// Xbox / PlayStation controllers paired with the phone: Gamepad API "standard" layout -> GameStation keys.
const assert = require('assert');
const {padKeys, padAxes} = require('../apps/mgu_gamestation/gamepad_map');
const html = require('../apps/mgu_gamestation/phone_page');

const pad = (pressed, axes) => ({buttons: Array.from({length: 17}, (_, i) => ({pressed: pressed.includes(i), value: pressed.includes(i) ? 1 : 0})),
    axes: axes || [0, 0, 0, 0]});
const keys = (kind, pressed, axes) => { const p = pad(pressed, axes); return Object.keys(padKeys(kind, p.buttons, p.axes)).sort(); };

// Positional faces: bottom, right, left, top.
assert.deepStrictEqual(keys('gba', [0]), ['b'], 'Xbox A / Cross (bottom) is B on Nintendo systems');
assert.deepStrictEqual(keys('gba', [1]), ['a'], 'Xbox B / Circle (right) is A');
assert.deepStrictEqual(keys('nds', [2, 3]), ['x', 'y']);
assert.deepStrictEqual(keys('ps1', [0, 1, 2, 3]), ['a', 'b', 'x', 'y']);
assert.deepStrictEqual(keys('ps1', [0]), ['a'], 'Cross is GameStation a (PlayStation Cross) on PS1');
assert.deepStrictEqual(keys('genesis', [2, 0, 1]), ['a', 'b', 'c'], 'Mega Drive A B C left to right');
assert.deepStrictEqual([0, 1, 2, 3].map(i => keys('neogeo', [i])[0]), ['a', 'b', 'c', 'x'], 'Neo Geo A B C D as RetroArch lays them out');
assert.deepStrictEqual(keys('megacd', [2, 0, 1]), ['a', 'b', 'c'], 'Mega-CD like the Mega Drive');
assert.deepStrictEqual(keys('a800', [0]), ['a'], 'Atari fire on the bottom button');
assert.deepStrictEqual(keys('pokemini', [2]), ['c'], 'Pokemon mini C on the left button');
// Shoulders, triggers, Back/Share, Start/Options, D-pad.
assert.deepStrictEqual(keys('ps1', [4, 5, 6, 7, 8, 9]), ['l', 'l2', 'r', 'r2', 'select', 'start']);
assert.deepStrictEqual(keys('nes', [12, 15]), ['right', 'up']);
// Sticks: left stick directions, right stick the second D-pad; dead zone 0.5.
assert.deepStrictEqual(keys('nes', [], [-0.9, 0.8, 0, 0]), ['down', 'left']);
assert.deepStrictEqual(keys('nes', [], [0.3, -0.4, 0, 0]), []);
assert.deepStrictEqual(keys('vb', [], [0, 0, 0.9, -0.9]), ['rRight', 'rUp']);
// Analog triggers report value without pressed on some browsers.
assert.deepStrictEqual(Object.keys(padKeys('ps1', [{}, {}, {}, {}, {}, {}, {pressed: false, value: 0.8}], [])), ['l2']);
// N64: bottom A, left B, right/top C down/C up; triggers Z (LT) and R (RT is r2 -> not an N64 key, RB is R).
assert.deepStrictEqual(keys('n64', [0, 2]), ['a', 'b']);
assert.deepStrictEqual(keys('n64', [1, 3]), ['rDown', 'rUp']);
assert.deepStrictEqual(keys('n64', [], [0, 0, -0.9, 0]), ['rLeft'], 'right stick = C buttons');
assert.deepStrictEqual(padAxes([0.123, -1.5, 0.9]), [0.12, -1], 'left stick, clamped, 1/100 steps');
// The phone page inlines the same function and polls navigator.getGamepads().
assert.ok(html.indexOf('var padKeys=function padKeys(kind, buttons, axes)') >= 0);
assert.ok(/ANALOG=\["n64"\]/.test(html) && /m\.axes=pad\.axes/.test(html), 'stick sent for N64');
assert.ok(/navigator\.getGamepads/.test(html) && /type:'gameMenu'/.test(html));
// .chd / .iso fit several consoles: the page asks which one; BIOS files go to /bios.
assert.ok(/"chd":\["ps1","pcecd","neocd","megacd"\]/.test(html) && /id="kind"/.test(html), 'console chooser for disc images');
assert.ok(/id="biosform"/.test(html) && html.indexOf("api('/bios?name='") >= 0 && /syscard3\.pce/.test(html), 'BIOS upload');
new Function(/<script>([\s\S]*)<\/script>/.exec(html)[1]);
console.log('ok: Xbox / PlayStation controllers via the phone: positional faces, shoulders, triggers, sticks, page script');
