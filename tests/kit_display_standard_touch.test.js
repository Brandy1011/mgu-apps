'use strict';
// kit/runtime/display.js: where the kit does not run the screen (Standard layout, or a CID that is not
// 1920 x 720) the renderer still routes the page's touches to the app. The page's own targets (buttons,
// list entries) must answer a tap there too, not only the tabs (MGU Video Hub issue #24).
const assert = require('assert');
const path = require('path');
const KIT = path.join(__dirname, '..', 'kit', 'runtime');
const { Display } = require(path.join(KIT, 'display'));

const noop = () => {};
const spec = { id: 'std_touch', title: 'Std', screens: [{ name: 'MAIN', kind: 'canvas', title: 'Std',
    buttons: [['BTN_ACTION', 'Play']] }] };
const theme = () => ({ bg: '#000000', text: '#ffffff', dim: '#888888', accent: '#3399ff' });

function make(screen, layout) {
    const settings = { get: (k) => (k === 'layout' ? layout : undefined), onChange: noop };
    const ui = { onVisible: noop, isVisible: (n) => n === 'MAIN', visible: noop, onClick: noop };
    process.env.MGU_RENDERER = 'software';
    const display = new Display(ui, { info: noop, warn: noop, error: (...a) => { throw new Error(a.join(' ')); } }, spec, settings, theme);
    delete process.env.MGU_RENDERER;
    const claims = [];
    display.gpu = { screen, ready: true, touch: true, native: true, visible: true,
        place: noop, grab: noop, claim: (r) => claims.push(r), frame: noop, show: noop };
    display._place();
    display._shown = () => true;
    return { display, claims };
}

async function check(screen, layout, label) {
    const { display, claims } = make(screen, layout);
    assert.ok(!display.own(), label + ': the kit does not run the screen');
    assert.ok(display.active(), label + ': the renderer draws the page');
    const runs = [], tabs = [];
    display.onTab = (i) => tabs.push(i);
    const r = display.canvas(1600, 520);
    r.tabRects = [{ i: 0, x: 0, y: 0, w: 200, h: 50 }, { i: 1, x: 200, y: 0, w: 200, h: 50 }];
    r.target(100, 200, 300, 80, () => runs.push('ITEM_0'), 'ITEM_0', 10);
    r.target(1300, 450, 200, 52, () => runs.push('STOP'), 'STOP', 26);
    await display.present('MAIN_GFX', r, () => Promise.resolve());
    const claim = claims[claims.length - 1];
    assert.ok(claim && claim.length === 1 && claim[0].w >= 1600 && claim[0].h >= 520, label + ': the whole page is claimed');

    display._touch(1, 150, 230); display._touch(3, 152, 232);
    display._touch(1, 1400, 470); display._touch(3, 1400, 470);
    display._touch(1, 250, 20); display._touch(3, 250, 20);
    // down on one target, up on another: no tap
    display._touch(1, 150, 230); display._touch(3, 1400, 470);
    await new Promise((res) => setImmediate(res));
    assert.deepStrictEqual(runs, ['ITEM_0', 'STOP'], label + ': page targets answer a tap');
    assert.deepStrictEqual(tabs, [1], label + ': tabs still answer');

    // an app without tabs but with buttons still gets its page's touches
    display.onTab = null;
    const r2 = display.canvas(1600, 520);
    r2.target(100, 200, 300, 80, noop, 'ONLY', 10);
    await display.present('MAIN_GFX', r2, () => Promise.resolve());
    assert.strictEqual(claims[claims.length - 1].length, 1, label + ': page with targets is claimed without tabs');
    const r3 = display.canvas(1600, 520);
    await display.present('MAIN_GFX', r3, () => Promise.resolve());
    assert.strictEqual(claims[claims.length - 1].length, 0, label + ': nothing to tap, nothing claimed');
    clearInterval(display.keepTimer);
}

(async () => {
    await check({ w: 1280, h: 480 }, 'full', '8.8" CID (1280 x 480)');
    await check({ w: 1920, h: 720 }, 'standard', 'Standard layout');
    console.log('ok: kit display: page targets answer taps where the kit does not run the screen');
})().catch((e) => { console.error(e); process.exit(1); });
