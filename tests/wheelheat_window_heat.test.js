'use strict';
// Offline tests for rear window / windscreen heating (virtual IHKA button
// presses with an app-side timer). No vehicle access.
const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../apps/g21_wheelheat/window_heat');

const T0 = Date.UTC(2026, 11, 18, 6, 0, 0);
const CFG = { autoEnabled: true, belowTemp: 8, rearWindowAuto: true, rearWindowMins: 6,
    frontWindowAuto: true, frontWindowMins: 3 };

/** Simulated IHKA: a press toggles the heater (like the real button). */
function car(opts = {}) {
    const state = { rear: 0, front: 0, ...opts.initial };
    const keys = { 0x02: 'rear', 0x1A: 'front' };
    const io = {
        presses: [], events: [], readFails: 0, idReads: 0, busyReads: 0,
        async readIdentity() {
            io.idReads++;
            if (opts.identity === null) return { ok: false, error: 'No ECU response (timeout)', raw: 'Timeout' };
            return { ok: true, index: opts.identity || '0F2830', raw: '62 F1 50 ' + (opts.identity || '0F2830') };
        },
        async readStatus() {
            if (io.busyReads > 0) { io.busyReads--; return { ok: false, error: 'diagnostic channel busy' }; }
            if (io.readFails > 0) { io.readFails--; return { ok: false, error: 'No ECU response (timeout)', raw: 'Timeout' }; }
            return { ok: true, status: { ...state }, raw: 'rear=' + state.rear + ' front=' + state.front };
        },
        async press(key) {
            io.presses.push(key);
            const id = keys[key];
            const keyStates = new Array(41).fill(0);
            if (opts.frontMissing && id === 'front') { keyStates[24] = 2; return { ok: true, keyStates, raw: 'press 71 .. 02' }; }
            if (opts.ignorePress) return { ok: true, keyStates, raw: 'press 71' };
            state[id] = state[id] ? 0 : 1;
            return { ok: true, keyStates, raw: 'press 71' };
        },
        record(kind, message) { io.events.push(kind + ' ' + message); },
        state,
    };
    return io;
}

async function run(t, io, { seconds, cfg = CFG, temp = 2, mayContinue = () => true, startAllowed = () => true }) {
    const wh = new W.WindowHeat(io);
    for (let s = 0; s <= seconds; s++) {
        const now = T0 + s * 1000;
        t.mock.timers.setTime(now);
        await wh.step({ now, ignition: T0, vehicleOn: true, startAllowed: startAllowed(s),
            mayContinue: mayContinue(s), tempC: temp, tempAt: now, cfg });
    }
    return wh;
}

test('decodes D8DB bytes 5 (rear) and 6 (windscreen)', () => {
    const p = new Array(28).fill(0);
    p[5] = 2; p[6] = 255;
    assert.deepEqual(W.decodeStatus(p), { rear: 2, front: null });
    assert.deepEqual(W.decodeStatus([0, 0]), { rear: null, front: null });
    assert.deepEqual(W.pressRequest(0x02, true), [0x01, 0xA1, 0x26, 0x02, 0x01]);
    assert.deepEqual(W.pressRequest(0x1A, false), [0x01, 0xA1, 0x26, 0x1A, 0x00]);
    assert.equal(W.acceptRoutine([0x71, 0x01, 0xA1, 0x26, 0]), true);
    assert.equal(W.acceptRoutine([0x7F, 0x31, 0x22]), true);
    assert.equal(W.acceptRoutine([0x6E, 0xD0, 0x74]), false);
});

test('both windows switch ON after the cold dwell and OFF after 3 / 6 minutes', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const io = car();
    const wh = await run(t, io, { seconds: 120 });
    assert.equal(io.state.rear, 1);
    assert.equal(io.state.front, 1);
    assert.deepEqual(io.presses, [0x02, 0x1A], 'one press each, after the 15 s dwell');
    assert.ok(wh.remaining('rear', T0 + 120000) > 250);
    const done = await run(t, io, { seconds: 0 }); // fresh controller does nothing by itself
    assert.equal(done.active, false);

    const io2 = car();
    const wh2 = await run(t, io2, { seconds: 15 + 2 + 3 * 60 + 10 });
    assert.equal(io2.state.front, 0, 'windscreen OFF after 3 min');
    assert.equal(io2.state.rear, 1, 'rear still ON');
    assert.equal(wh2.channels.front.note, 'OFF');
    const io3 = car();
    await run(t, io3, { seconds: 15 + 2 + 6 * 60 + 10 });
    assert.equal(io3.state.rear, 0, 'rear OFF after 6 min');
    assert.equal(io3.presses.length, 4);
});

test('a window that is already ON is not touched (no toggle OFF)', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const io = car({ initial: { rear: 1 } });
    await run(t, io, { seconds: 60 });
    assert.equal(io.state.rear, 1);
    assert.deepEqual(io.presses, [0x1A]);
    assert.ok(io.events.some(e => /WINDOW SKIP Rear window already ON/.test(e)));
});

test('driver switches OFF with the physical button: no OFF press later', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const io = car();
    const wh = new W.WindowHeat(io);
    for (let s = 0; s <= 15 + 2 + 6 * 60 + 20; s++) {
        const now = T0 + s * 1000;
        t.mock.timers.setTime(now);
        if (s === 60) io.state.rear = 0; // physical button
        await wh.step({ now, ignition: T0, vehicleOn: true, startAllowed: true, mayContinue: true,
            tempC: 2, tempAt: now, cfg: { ...CFG, frontWindowAuto: false } });
    }
    assert.equal(io.state.rear, 0);
    assert.deepEqual(io.presses, [0x02], 'only the ON press');
    assert.ok(io.events.some(e => /WINDOW MANUAL OFF Rear window/.test(e)));
});

test('unreadable status never leads to a press', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const io = car();
    io.readFails = 100;
    const wh = await run(t, io, { seconds: 120 });
    assert.equal(io.presses.length, 0);
    assert.equal(wh.channels.rear.note, 'IHKA status unreadable');
});

test('STOP switches an app-started window OFF only if it still reads ON', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const io = car();
    await run(t, io, { seconds: 60, mayContinue: s => s < 40 });
    assert.equal(io.state.rear, 0);
    assert.equal(io.state.front, 0);
    assert.deepEqual(io.presses, [0x02, 0x1A, 0x02, 0x1A]);
});

test('windscreen not fitted: reported once, no further presses', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const io = car({ frontMissing: true });
    const wh = await run(t, io, { seconds: 60 });
    assert.equal(wh.channels.front.note, 'not installed');
    assert.equal(io.presses.filter(k => k === 0x1A).length, 1);
    assert.equal(io.state.rear, 1);
});

test('press without effect is retried once, then given up', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const io = car({ ignorePress: true });
    const wh = await run(t, io, { seconds: 60, cfg: { ...CFG, frontWindowAuto: false } });
    assert.equal(io.presses.length, 2);
    assert.equal(wh.channels.rear.note, 'no effect');
});

test('above the temperature limit or outside the start window nothing happens', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const warm = car();
    await run(t, warm, { seconds: 60, temp: 12 });
    assert.equal(warm.presses.length, 0);
    const late = car();
    await run(t, late, { seconds: 60, startAllowed: () => false });
    assert.equal(late.presses.length, 0);
});

test('IHKA_G11 (G30) has the IHKA_G05 layout and switches both windows', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const io = car({ identity: '0F21B0' });
    await run(t, io, { seconds: 60 });
    assert.deepEqual(io.presses, [0x02, 0x1A]);
    assert.equal(io.state.rear, 1);
    assert.equal(io.state.front, 1);
    assert.ok(io.events.some(e => /^WINDOW IHKA IHKA_G11 \(0F21B0\) verified/.test(e)));
});

test('IHKA_G09 and unknown variants are skipped without a press', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    for (const [index, name] of [['0F2838', 'IHKA_G09'], ['0F9999', 'unknown variant']]) {
        const io = car({ identity: index });
        const wh = await run(t, io, { seconds: 90 });
        assert.equal(io.presses.length, 0, index);
        assert.equal(io.idReads, 1, 'identity read once per drive');
        assert.equal(wh.channels.rear.note, 'IHKA ' + name + ' not verified');
        assert.equal(wh.channels.front.note, 'IHKA ' + name + ' not verified');
        assert.equal(io.events.filter(e => /^WINDOW SKIP IHKA/.test(e)).length, 1);
    }
});

test('unreadable IHKA identity: no press', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const io = car({ identity: null });
    const wh = await run(t, io, { seconds: 90 });
    assert.equal(io.presses.length, 0);
    assert.equal(io.idReads, 3);
    assert.equal(wh.channels.rear.note, 'IHKA identity unreadable');
});

test('a busy diagnostic channel is retried and does not count as a failed read', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const io = car();
    io.busyReads = 4;
    await run(t, io, { seconds: 60, cfg: { ...CFG, frontWindowAuto: false } });
    assert.equal(io.state.rear, 1);
    assert.deepEqual(io.presses, [0x02]);
});

test('identity index decoding', () => {
    assert.equal(W.indexOf([0x0F, 0x28, 0x30, 0x01]), '0F2830');
    assert.equal(W.indexOf([0x0F]), null);
    assert.equal(W.acceptRead(0xF150)([0x62, 0xF1, 0x50, 0x0F]), true);
    assert.equal(W.acceptRead(0xF150)([0x62, 0xD8, 0xDB, 0]), false);
});
