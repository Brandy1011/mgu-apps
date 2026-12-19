'use strict';

/**
 * Rear window (HHS) and windscreen (HFS) heating through the climate panel.
 *
 * IHKA_G05.prg (docs/sgbd-seat-heating.md, md5 818700eb...):
 *   status  22 D8DB  byte 5 STAT_KLIMA_VORN_PRG_HHS_EIN, byte 6 ..._HFS_EIN,
 *                    TAB_KLIMA_SCHEIBENHEIZUNG 0 AUS, 1 EIN, 2 getaktet, 255 invalid
 *   button  31 01 A126 TASTE AKTION  (TAB_TASTEN_KLIMA: 0x02 HHS, 0x1A HFS;
 *                    AKTION 1 pressed, 0 released). The reply carries the key
 *                    states; byte 1 STAT_TASTE_HHS_EIN, byte 24 STAT_TASTE_HFS_EIN,
 *                    2 = not installed.
 *
 * A press is a virtual button press: it TOGGLES the heater through the normal
 * vehicle logic, so the physical buttons keep working. Therefore a press is
 * only ever sent after a fresh status read that shows the opposite state, and
 * an unreadable state never leads to a press. The app keeps its own timer and
 * switches the heater off with a second press, again only after reading ON.
 *
 * Byte positions and key codes: IHKA_G05.prg and IHKA_G11.prg have identical
 * RES_0xD8DB_D, TAB_KLIMA_SCHEIBENHEIZUNG and TAB_TASTEN_KLIMA, and the same
 * positions for STAT_TASTE_HHS_EIN (1) / STAT_TASTE_HFS_EIN (24) in
 * RES_0xA126_R (IHKA_G11 only lacks the six trailing reserve bytes). Before the
 * first press of a drive the app reads the IHKA identification (22 F150) and
 * works only with these two variants; IHKA_G09 and unknown variants are
 * skipped, because their layout is not verified.
 */
const { sgbdName } = require('./ecu_profile');

const IHKA = 0x78;
const DID_ID = 0xF150;
const VERIFIED_IHKA = { '0F2830': 'IHKA_G05', '0F21B0': 'IHKA_G11' };
const DID_STATUS = 0xD8DB;
const ROUTINE = 0xA126;
const WINDOWS = {
    rear: { name: 'Rear window', key: 0x02, statusByte: 5, keyByte: 1,
        enable: 'rearWindowAuto', mins: 'rearWindowMins' },
    front: { name: 'Windscreen', key: 0x1A, statusByte: 6, keyByte: 24,
        enable: 'frontWindowAuto', mins: 'frontWindowMins' },
};
const COLD_DWELL_MS = 15000;
const VERIFY_MS = 2000;
const MONITOR_MS = 30000;
const READ_RETRY_MS = 5000;
const MAX_READ_FAILS = 3;
const MAX_PRESSES = 2;
// Busy channel / transport not accepting yet: retry soon, not a failed read.
const TRANSIENT_RE = /busy|TEMPORARILY_NOT_ACCEPTED|transport refused/i;
const TRANSIENT_RETRY_MS = 2000;
const MAX_TRANSIENT = 10;

/** Positive D8DB payload (after 62 D8 DB) -> { rear, front } with
 * 0 off, 1 on, 2 pulsed, null = invalid / missing. */
function decodeStatus(payload) {
    const value = n => Array.isArray(payload) && payload.length > n &&
        [0, 1, 2].includes(payload[n]) ? payload[n] : null;
    return { rear: value(WINDOWS.rear.statusByte), front: value(WINDOWS.front.statusByte) };
}
const isOn = v => v === 1 || v === 2;
const label = v => v === 0 ? 'OFF' : v === 1 ? 'ON' : v === 2 ? 'ON (pulsed)' : 'unknown';

function pressRequest(key, pressed) {
    return [0x01, ROUTINE >> 8, ROUTINE & 255, key, pressed ? 1 : 0];
}
function acceptRoutine(uds) {
    return Array.isArray(uds) && uds.length >= 3 && (
        (uds[0] === 0x71 && uds[1] === 0x01 && uds[2] === (ROUTINE >> 8) && uds[3] === (ROUTINE & 255)) ||
        (uds[0] === 0x7F && uds[1] === 0x31));
}
function acceptRead(did) {
    return uds => Array.isArray(uds) && uds.length >= 3 && (
        (uds[0] === 0x62 && uds[1] === (did >> 8) && uds[2] === (did & 255)) || (uds[0] === 0x7F && uds[1] === 0x22));
}
const acceptStatus = acceptRead(DID_STATUS);
/** Identification payload (after 62 F1 50) -> variant index like "0F2830". */
function indexOf(payload) {
    return Array.isArray(payload) && payload.length >= 3 ?
        payload.slice(0, 3).map(n => n.toString(16).toUpperCase().padStart(2, '0')).join('') : null;
}

/**
 * One controller per ignition. io:
 *   readIdentity() -> { ok, index, raw, error }
 *   readStatus() -> { ok, status: {rear, front}, raw, error }
 *   press(key)   -> { ok, keyStates: [..] | null, raw, error }
 *   record(kind, message)
 */
class WindowHeat {
    constructor(io) {
        this.io = io;
        this.ignition = null;
        this.coldSince = null;
        this.channels = {};
        this.reset(null);
    }
    reset(ignition) {
        this.ignition = ignition;
        this.coldSince = null;
        this.fired = false;
        this.identity = { state: 'unknown', note: '', nextAt: 0, fails: 0, transient: 0 };
        for (const id of Object.keys(WINDOWS))
            this.channels[id] = { id, state: 'idle', note: 'no command', nextAt: 0,
                fails: 0, transient: 0, presses: 0, deadline: 0, actual: null };
    }
    /** Once per drive, before the first press: only verified IHKA variants. */
    async ensureIdentity(now) {
        const idt = this.identity;
        if (idt.state !== 'unknown') return idt.state === 'ok';
        if (now < idt.nextAt) return false;
        const r = await this.io.readIdentity();
        if (r.ok && VERIFIED_IHKA[r.index]) {
            idt.state = 'ok';
            this.io.record('WINDOW IHKA', VERIFIED_IHKA[r.index] + ' (' + r.index + ') verified for window heating | ' + r.raw);
            return true;
        }
        const block = (note, message) => {
            Object.assign(idt, { state: 'blocked', note });
            this.io.record('WINDOW SKIP', message);
            return false;
        };
        if (r.ok) {
            const name = sgbdName(IHKA, r.index) || 'unknown variant';
            return block('IHKA ' + name + ' not verified', 'IHKA ' + name + ' (' + r.index + ') is not ' +
                Object.values(VERIFIED_IHKA).join(' / ') + '; its status bytes and button codes are not verified, nothing sent | ' + r.raw);
        }
        if (TRANSIENT_RE.test(r.error || '') && ++idt.transient < MAX_TRANSIENT) {
            idt.nextAt = now + TRANSIENT_RETRY_MS;
            return false;
        }
        idt.fails++;
        idt.nextAt = now + READ_RETRY_MS;
        if (idt.fails >= MAX_READ_FAILS)
            return block('IHKA identity unreadable', 'IHKA identification (22 F150) unreadable: ' +
                (r.error || 'no reply') + '; nothing sent | ' + (r.raw || '-'));
        return false;
    }
    remaining(id, now) {
        const c = this.channels[id];
        return c.state === 'running' ? Math.max(0, Math.ceil((c.deadline - now) / 1000)) : 0;
    }
    get active() {
        return Object.values(this.channels).some(c => !['idle', 'done'].includes(c.state));
    }
    /** Called once a second. ctx: { now, ignition, vehicleOn, startAllowed,
     * mayContinue, tempC, tempAt, cfg }. Returns after at most one diagnostic
     * exchange per channel. */
    async step(ctx) {
        const { now, cfg } = ctx;
        if (ctx.ignition !== this.ignition) this.reset(ctx.ignition);
        if (!ctx.vehicleOn) return;
        const stopAll = !ctx.mayContinue || !cfg.autoEnabled;
        if (!this.fired && !stopAll && ctx.startAllowed) {
            const cold = Number.isFinite(ctx.tempC) && Number.isFinite(ctx.tempAt) &&
                ctx.tempAt <= now && now - ctx.tempAt <= 120000 && ctx.tempC <= Number(cfg.belowTemp);
            if (!cold) this.coldSince = null;
            else {
                if (this.coldSince === null) this.coldSince = now;
                if (now - this.coldSince >= COLD_DWELL_MS) {
                    this.fired = true;
                    for (const [id, w] of Object.entries(WINDOWS)) {
                        if (!cfg[w.enable]) continue;
                        const mins = Number(cfg[w.mins]);
                        if (!Number.isInteger(mins) || mins < 1 || mins > 30) {
                            this.finish(id, 'invalid duration ' + cfg[w.mins]);
                            continue;
                        }
                        Object.assign(this.channels[id], { state: 'starting', nextAt: now, durationMs: mins * 60000,
                            note: 'start pending' });
                        this.io.record('PLAN', w.name + ' ON planned for ' + mins + ' min (climate panel button)');
                    }
                }
            }
        }
        for (const id of Object.keys(WINDOWS)) await this.stepChannel(id, ctx, stopAll);
    }
    finish(id, note) {
        Object.assign(this.channels[id], { state: 'done', note });
    }
    async read(id, c, now) {
        const r = await this.io.readStatus();
        const value = r.ok ? r.status[id] : null;
        if (r.ok) { c.actual = value; c.fails = 0; return { value, raw: r.raw }; }
        if (TRANSIENT_RE.test(r.error || '') && ++c.transient < MAX_TRANSIENT) {
            c.nextAt = now + TRANSIENT_RETRY_MS;
            return { error: r.error, raw: r.raw, transient: true };
        }
        c.fails++;
        c.nextAt = now + READ_RETRY_MS;
        return { error: r.error || 'no reply', raw: r.raw };
    }
    async press(id, c) {
        const w = WINDOWS[id];
        c.presses++;
        const r = await this.io.press(w.key);
        const keyState = r.keyStates && r.keyStates.length > w.keyByte ? r.keyStates[w.keyByte] : null;
        return { ok: r.ok, notInstalled: keyState === 2, raw: r.raw, error: r.error };
    }
    async stepChannel(id, ctx, stopAll) {
        const w = WINDOWS[id], c = this.channels[id], now = ctx.now;
        if (c.state === 'idle' || c.state === 'done') return;
        if (stopAll && c.state === 'starting') {
            this.finish(id, 'cancelled before ON');
            this.io.record('WINDOW CANCELLED', w.name + ': no ON sent');
            return;
        }
        if (stopAll && (c.state === 'running' || c.state === 'verifying')) {
            Object.assign(c, { state: 'stopping', nextAt: now, fails: 0, presses: 0 });
            this.io.record('WINDOW STOP', w.name + ': OFF requested (STOP or AutoHeat disabled)');
        }
        if (c.state === 'running' && now >= c.deadline) {
            Object.assign(c, { state: 'stopping', nextAt: now, fails: 0, presses: 0 });
            this.io.record('WINDOW TIMER', w.name + ': app timer ended, switching OFF');
        }
        if (now < c.nextAt) return;

        if (c.state === 'starting') {
            if (!(await this.ensureIdentity(now))) {
                if (this.identity.state === 'blocked') this.finish(id, this.identity.note);
                return;
            }
            const r = await this.read(id, c, now);
            if (r.error) {
                if (c.fails >= MAX_READ_FAILS) {
                    this.finish(id, 'IHKA status unreadable');
                    this.io.record('WINDOW START FAILED', w.name + ': IHKA D8DB unreadable (' + r.error + '); nothing sent');
                }
                return;
            }
            if (r.value === null) {
                this.finish(id, 'not available');
                this.io.record('WINDOW SKIP', w.name + ': IHKA reports no valid state | ' + r.raw);
                return;
            }
            if (isOn(r.value)) {
                this.finish(id, 'already ON, left to driver');
                this.io.record('WINDOW SKIP', w.name + ' already ' + label(r.value) + '; not touched | ' + r.raw);
                return;
            }
            if (c.presses >= MAX_PRESSES) {
                this.finish(id, 'no effect');
                this.io.record('WINDOW START FAILED', w.name + ': still OFF after ' + c.presses + ' button presses');
                return;
            }
            const p = await this.press(id, c);
            this.io.record(p.ok ? 'WINDOW PRESS' : 'WINDOW PRESS FAILED', w.name + ' button press for ON | ' +
                (p.raw || p.error || '-'));
            if (p.notInstalled) {
                this.finish(id, 'not installed');
                this.io.record('WINDOW SKIP', w.name + ': IHKA reports the button as not installed');
                return;
            }
            // Even an unconfirmed press may have toggled the heater: verify by reading.
            Object.assign(c, { state: 'verifying', nextAt: Date.now() + VERIFY_MS, fails: 0 });
            return;
        }
        if (c.state === 'verifying') {
            const r = await this.read(id, c, now);
            if (r.error) {
                if (c.fails >= MAX_READ_FAILS) {
                    this.finish(id, 'state unknown after press');
                    this.io.record('WINDOW UNCONFIRMED', w.name + ': state unreadable after the press; ' +
                        'no further press (vehicle switches it off itself)');
                }
                return;
            }
            if (isOn(r.value)) {
                Object.assign(c, { state: 'running', deadline: now + c.durationMs, nextAt: now + MONITOR_MS,
                    note: 'ON (app timer)' });
                this.io.record('WINDOW ON', w.name + ' ' + label(r.value) + ' confirmed by IHKA; OFF in ' +
                    Math.round(c.durationMs / 60000) + ' min | ' + r.raw);
            } else {
                Object.assign(c, { state: 'starting', nextAt: now + 3000 });
                this.io.record('WINDOW RETRY', w.name + ' reads ' + label(r.value) + ' after the press | ' + r.raw);
            }
            return;
        }
        if (c.state === 'running') {
            const r = await this.read(id, c, now);
            if (r.error) { c.nextAt = now + MONITOR_MS; return; }
            if (!isOn(r.value)) {
                this.finish(id, 'switched OFF by driver or vehicle');
                this.io.record('WINDOW MANUAL OFF', w.name + ' reads ' + label(r.value) +
                    ' before the app timer ended; no OFF press | ' + r.raw);
                return;
            }
            c.nextAt = now + MONITOR_MS;
            return;
        }
        if (c.state === 'stopping') {
            const r = await this.read(id, c, now);
            if (r.error) {
                if (c.fails >= MAX_READ_FAILS) {
                    this.finish(id, 'OFF unconfirmed');
                    this.io.record('WINDOW STOP UNCONFIRMED', w.name + ': state unreadable; use the button');
                }
                return;
            }
            if (!isOn(r.value)) {
                this.finish(id, 'OFF');
                this.io.record('WINDOW OFF', w.name + ' ' + label(r.value) + ' | ' + r.raw);
                return;
            }
            if (c.presses >= MAX_PRESSES) {
                this.finish(id, 'OFF unconfirmed');
                this.io.record('WINDOW STOP UNCONFIRMED', w.name + ' still ON after ' + c.presses +
                    ' presses; use the button');
                return;
            }
            const p = await this.press(id, c);
            this.io.record(p.ok ? 'WINDOW PRESS' : 'WINDOW PRESS FAILED', w.name + ' button press for OFF | ' +
                (p.raw || p.error || '-'));
            Object.assign(c, { state: 'stopVerify', nextAt: Date.now() + VERIFY_MS, fails: 0 });
            return;
        }
        if (c.state === 'stopVerify') {
            const r = await this.read(id, c, now);
            if (r.error) {
                if (c.fails >= MAX_READ_FAILS) {
                    this.finish(id, 'OFF unconfirmed');
                    this.io.record('WINDOW STOP UNCONFIRMED', w.name + ': state unreadable after OFF press; no further press');
                }
                return;
            }
            if (!isOn(r.value)) {
                this.finish(id, 'OFF');
                this.io.record('WINDOW OFF', w.name + ' OFF confirmed by IHKA | ' + r.raw);
            } else Object.assign(c, { state: 'stopping', nextAt: now + 3000 });
        }
    }
}

module.exports = { IHKA, DID_ID, DID_STATUS, VERIFIED_IHKA, ROUTINE, WINDOWS, COLD_DWELL_MS, decodeStatus,
    label, isOn, indexOf, pressRequest, acceptRoutine, acceptRead, acceptStatus, WindowHeat };
