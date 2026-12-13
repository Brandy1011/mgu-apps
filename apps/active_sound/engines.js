/*
 * engines.js - the engine sound profiles of Active Sound.
 *
 * Shared by the head unit (Node 8) and the phone page (browser, AudioWorklet): plain
 * data, no syntax newer than ES2015, exported as module.exports or the global
 * ActiveSoundEngines.
 * * 21 profiles, 6 of them diesel.
 *
 * All profiles are original synthesis settings (generic engine layouts, no recordings,
 * no samples, no brand names). Combustion profiles ('pulse'):
 *   cyl / cycle   cylinders; crankshaft revolutions per working cycle (2 = four-stroke,
 *                 1 = rotary: each rotor fires once per eccentric-shaft revolution)
 *   fire          firing points as a fraction of the cycle (default: evenly spaced)
 *   amp           relative strength per firing (bank / header differences = burble)
 *   idle, redline virtual engine range in rpm
 *   body          exhaust resonances [Hz, Q, gain]
 *   decay         grit envelope of one firing in seconds
 *   grit, rough   noise in each pulse; random pulse-to-pulse variation (strongest at idle)
 *   thump         low-pass "pressure" share of the pulse
 *   orders        smooth harmonic layer [engine order per revolution, gain]
 *   intake        intake roar with throttle
 *   turbo         { whistle Hz at full boost, gain, bov = blow-off on lift }
 *   blower        { ratio x crank speed, gain } supercharger / e-motor whine
 *   knock         short high click per firing (diesel clatter, air-cooled twins)
 *   pops          overrun crackle; bangs: backfires on lift-off (default 0.6 x pops)
 *   fuel, jake    'diesel'; engine (compression) brake bark on overrun
 *   banks, bank   2 = V / boxer: two exhausts (stereo); bank per firing (crossplane: L R L L R L R R)
 *   pipe, mech    exhaust length in m (resonance); valvetrain tick level
 *   tone, bright  cabin low-pass: base Hz and extra Hz with load x rpm
 * Tonal profiles ('tonal', electric / turbine): layers [ratio x rpm/60 Hz, gain],
 * fm (vibrato depth), whine { f0, f1 Hz, gain }, noise { gain, f0, f1 Hz, q }.
 * source: 'rpm' follows the real engine speed, 'speed' the road speed (electric).
 */
(function (root, factory) {
    var api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.ActiveSoundEngines = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
    'use strict';
    var PROFILES = [
        { id: 'inline6', name: '直列六缸涡轮', short: 'I6 TURBO', kind: 'pulse', group: '运动',
            desc: '平顺直六，单涡轮，油门跟脚，带轻微啸叫。',
            pipe: 3.0, cyl: 6, cycle: 2, amp: [1, 0.96, 1, 0.97, 0.99, 0.95], idle: 750, redline: 7000,
            body: [[110, 3, 1], [230, 4, 0.7], [520, 5, 0.35], [1250, 3, 0.12]], decay: 0.006, grit: 0.25, rough: 0.12,
            thump: 0.9, orders: [[3, 0.5], [6, 0.25], [1.5, 0.12], [9, 0.08]], intake: 0.25,
            turbo: { whistle: 4200, gain: 0.07, bov: 0.1 }, pops: 0.5, tone: 900, bright: 2600 },
        { id: 'v8_cross', name: 'V8 双涡轮', short: 'V8 BITURBO', kind: 'pulse', group: '运动',
            desc: '十字曲轴 V8：怠速低沉咕噜，负荷下如雷，双涡轮。',
            banks: 2, bank: [0, 1, 0, 0, 1, 0, 1, 1], pipe: 3.2, cyl: 8, cycle: 2, amp: [1, 0.78, 1, 0.78, 0.78, 1, 0.78, 1], idle: 650, redline: 7200,
            body: [[85, 2.5, 1], [180, 3, 0.75], [380, 4, 0.4], [900, 3, 0.12]], decay: 0.009, grit: 0.3, rough: 0.18,
            thump: 1.1, orders: [[4, 0.5], [2, 0.3], [1, 0.15], [8, 0.15], [0.5, 0.1]], intake: 0.3,
            turbo: { whistle: 3600, gain: 0.05, bov: 0.12 }, pops: 0.8, tone: 700, bright: 2200 },
        { id: 'v8_muscle', name: 'V8 肌肉', short: 'V8 MUSCLE', kind: 'pulse', group: '经典',
            desc: '大排量 V8，高角度凸轮怠速抖动，带机械增压啸叫。',
            banks: 2, bank: [0, 1, 0, 0, 1, 0, 1, 1], pipe: 3.6, cyl: 8, cycle: 2, amp: [1, 0.65, 1, 0.7, 0.68, 1, 0.66, 1], idle: 750, redline: 6200,
            body: [[65, 2, 1], [140, 2.5, 0.8], [300, 3, 0.4], [700, 3, 0.12]], decay: 0.012, grit: 0.35, rough: 0.45,
            thump: 1.3, orders: [[4, 0.45], [2, 0.35], [0.5, 0.2], [1, 0.2]], intake: 0.45,
            blower: { ratio: 60, gain: 0.025 }, pops: 0.6, tone: 650, bright: 1800 },
        { id: 'v8_flat', name: 'V8 平面曲轴', short: 'V8 FLAT', kind: 'pulse', group: '竞速',
            desc: '高转平面曲轴 V8，声线硬朗明亮，直上 9000 rpm。',
            banks: 2, pipe: 2.6, cyl: 8, cycle: 2, amp: [1, 0.92, 1, 0.92, 1, 0.92, 1, 0.92], idle: 900, redline: 9000,
            body: [[150, 3, 1], [320, 4, 0.7], [700, 4, 0.4], [1600, 3, 0.2]], decay: 0.005, grit: 0.3, rough: 0.08,
            thump: 0.7, orders: [[4, 0.5], [8, 0.25], [2, 0.1]], intake: 0.35, pops: 0.5, tone: 1300, bright: 3500 },
        { id: 'v10', name: 'V10 竞速', short: 'V10', kind: 'pulse', group: '竞速',
            desc: '自然吸气 V10：嚎叫一路攀升至 8700 rpm。',
            banks: 2, pipe: 2.5, cyl: 10, cycle: 2, amp: [1, 0.93, 1, 0.93, 1, 0.93, 1, 0.93, 1, 0.93], idle: 1000, redline: 8700,
            body: [[170, 3, 1], [360, 4, 0.65], [780, 4, 0.4], [1800, 3, 0.2]], decay: 0.0045, grit: 0.25, rough: 0.06,
            thump: 0.6, orders: [[5, 0.5], [10, 0.25], [2.5, 0.15]], intake: 0.4, pops: 0.4, tone: 1500, bright: 4000 },
        { id: 'v12', name: 'V12 GT', short: 'V12', kind: 'pulse', group: '豪华',
            desc: '丝滑 V12：层次分明，平顺从容。',
            banks: 2, pipe: 3.0, cyl: 12, cycle: 2, idle: 700, redline: 8500,
            body: [[140, 2.5, 1], [300, 3, 0.6], [650, 3.5, 0.35], [1500, 3, 0.2]], decay: 0.005, grit: 0.15, rough: 0.04,
            thump: 0.7, orders: [[6, 0.6], [12, 0.25], [3, 0.12], [1.5, 0.05]], intake: 0.3, pops: 0.25, tone: 1200, bright: 3500 },
        { id: 'inline4', name: '直列四缸涡轮', short: 'I4 TURBO', kind: 'pulse', group: '运动',
            desc: '劲道四缸配大涡轮：啸叫加泄压阀声。',
            pipe: 2.8, cyl: 4, cycle: 2, amp: [1, 0.97, 1, 0.98], idle: 800, redline: 6800,
            body: [[120, 3, 1], [260, 4, 0.6], [600, 4, 0.3], [1400, 3, 0.15]], decay: 0.006, grit: 0.3, rough: 0.1,
            thump: 0.9, orders: [[2, 0.5], [4, 0.25], [1, 0.1]], intake: 0.35,
            turbo: { whistle: 5200, gain: 0.09, bov: 0.15 }, pops: 0.6, tone: 1000, bright: 2800 },
        { id: 'inline5', name: '直列五缸涡轮', short: 'I5 TURBO', kind: 'pulse', group: '运动',
            desc: '五缸：拉力传奇那不均匀的颤音。',
            pipe: 3.0, cyl: 5, cycle: 2, amp: [1, 0.88, 0.96, 0.86, 0.94], idle: 800, redline: 7000,
            body: [[100, 3, 1], [210, 3.5, 0.7], [470, 4, 0.35], [1100, 3, 0.15]], decay: 0.007, grit: 0.3, rough: 0.1,
            thump: 1, orders: [[2.5, 0.5], [5, 0.25], [1.25, 0.12], [0.5, 0.08]], intake: 0.35,
            turbo: { whistle: 4600, gain: 0.08, bov: 0.14 }, pops: 0.7, tone: 950, bright: 2600 },
        { id: 'flat6', name: '水平对置六缸自吸', short: 'FLAT-6', kind: 'pulse', group: '竞速',
            desc: '自然吸气水平对置六缸，进气粗粝，尖叫至 9000 rpm。',
            banks: 2, pipe: 2.4, cyl: 6, cycle: 2, amp: [1, 0.9, 1, 0.9, 1, 0.9], idle: 850, redline: 9000,
            body: [[130, 3, 1], [280, 4, 0.7], [640, 4.5, 0.45], [1500, 3, 0.25]], decay: 0.005, grit: 0.35, rough: 0.07,
            thump: 0.7, orders: [[3, 0.5], [6, 0.3], [1.5, 0.1]], intake: 0.5, pops: 0.4, tone: 1400, bright: 3800 },
        { id: 'flat4', name: '水平对置四缸', short: 'FLAT-4', kind: 'pulse', group: '经典',
            desc: '不等长排气歧管的水平对置四缸：错拍低吼。',
            banks: 2, pipe: 2.8, cyl: 4, cycle: 2, fire: [0, 0.27, 0.5, 0.79], amp: [1, 0.82, 1, 0.8], idle: 800, redline: 6800,
            body: [[90, 2.5, 1], [190, 3, 0.7], [420, 4, 0.3], [950, 3, 0.1]], decay: 0.008, grit: 0.3, rough: 0.15,
            thump: 1.1, orders: [[2, 0.4], [1, 0.3], [0.5, 0.15]], intake: 0.35,
            turbo: { whistle: 4000, gain: 0.08, bov: 0.16 }, pops: 0.6, tone: 850, bright: 2200 },
        { id: 'rotary', name: '双转子', short: 'ROTARY', kind: 'pulse', group: '竞速',
            desc: '双转子发动机：蜂鸣高转，回火噼啪不断。',
            pipe: 2.2, cyl: 2, cycle: 1, amp: [1, 0.95], idle: 900, redline: 9000,
            body: [[180, 2, 1], [400, 3, 0.7], [900, 3, 0.5], [2000, 2.5, 0.3]], decay: 0.003, grit: 0.55, rough: 0.1,
            thump: 0.6, orders: [[2, 0.4], [4, 0.3], [6, 0.2], [8, 0.1]], intake: 0.3,
            turbo: { whistle: 4800, gain: 0.06, bov: 0.12 }, pops: 1, tone: 1500, bright: 3500 },
        { id: 'f1_v6', name: '方程式 V6 混动', short: 'F-V6 HYBRID', kind: 'pulse', group: '竞速',
            desc: '赛车 V6 涡轮混动：15000 rpm，涡轮与电机齐啸。',
            banks: 2, pipe: 1.6, cyl: 6, cycle: 2, amp: [1, 0.95, 1, 0.95, 1, 0.95], idle: 4000, redline: 15000,
            body: [[300, 3, 1], [650, 4, 0.6], [1400, 4, 0.35], [2800, 3, 0.2]], decay: 0.0025, grit: 0.3, rough: 0.03,
            thump: 0.4, orders: [[3, 0.5], [6, 0.25], [1.5, 0.1]], intake: 0.3,
            turbo: { whistle: 7000, gain: 0.07, bov: 0 }, blower: { ratio: 14, gain: 0.03 }, pops: 0.3, tone: 2000, bright: 5000 },
        { id: 'diesel4', name: '柴油直列四缸', short: 'DIESEL I4', kind: 'pulse', group: '柴油', fuel: 'diesel',
            desc: '日常涡轮柴油四缸：怠速粗粝，中段拉力足。',
            pipe: 3.4, mech: 0.03, cyl: 4, cycle: 2, amp: [1, 0.95, 0.98, 0.94], idle: 800, redline: 4800,
            body: [[90, 2.5, 1], [200, 3, 0.6], [450, 3.5, 0.3], [1000, 3, 0.08]], decay: 0.009, grit: 0.4, rough: 0.12,
            thump: 1, orders: [[2, 0.5], [1, 0.2], [4, 0.12]], intake: 0.45, knock: 0.6,
            turbo: { whistle: 3600, gain: 0.1, bov: 0.04 }, pops: 0, tone: 700, bright: 1500 },
        { id: 'diesel6', name: '柴油直列六缸', short: 'DIESEL I6', kind: 'pulse', group: '柴油', fuel: 'diesel',
            desc: '大柴油六缸：怠速敲击，涡轮扭矩深沉。',
            pipe: 3.4, mech: 0.03, cyl: 6, cycle: 2, amp: [1, 0.95, 1, 0.96, 0.98, 0.94], idle: 650, redline: 4600,
            body: [[75, 2.5, 1], [160, 3, 0.6], [350, 3.5, 0.3], [800, 3, 0.08]], decay: 0.01, grit: 0.4, rough: 0.1,
            thump: 1.1, orders: [[3, 0.5], [1.5, 0.25], [6, 0.1]], intake: 0.5, knock: 0.5,
            turbo: { whistle: 3200, gain: 0.09, bov: 0.05 }, pops: 0, tone: 650, bright: 1500 },
        { id: 'diesel_v6', name: '柴油 V6 双涡轮', short: 'DIESEL V6', kind: 'pulse', group: '柴油', fuel: 'diesel',
            desc: '三升 V6 柴油：平顺深沉，扭矩充沛。',
            banks: 2, pipe: 3.3, mech: 0.03, cyl: 6, cycle: 2, amp: [1, 0.9, 1, 0.9, 1, 0.9], idle: 650, redline: 4800,
            body: [[80, 2.5, 1], [170, 3, 0.65], [380, 3.5, 0.3], [850, 3, 0.1]], decay: 0.01, grit: 0.38, rough: 0.1,
            thump: 1.15, orders: [[3, 0.5], [1.5, 0.3], [6, 0.1]], intake: 0.45, knock: 0.45,
            turbo: { whistle: 3400, gain: 0.08, bov: 0.05 }, pops: 0, tone: 680, bright: 1600 },
        { id: 'diesel_v8', name: '柴油 V8 双涡轮', short: 'DIESEL V8', kind: 'pulse', group: '柴油', fuel: 'diesel',
            desc: '双涡轮大 V8 柴油：低沉厚重的轰鸣。',
            banks: 2, bank: [0, 1, 0, 0, 1, 0, 1, 1], pipe: 3.5, mech: 0.03, cyl: 8, cycle: 2, amp: [1, 0.8, 1, 0.8, 0.8, 1, 0.8, 1], idle: 600, redline: 4600,
            body: [[65, 2.2, 1], [140, 2.8, 0.7], [310, 3.2, 0.35], [720, 3, 0.1]], decay: 0.012, grit: 0.38, rough: 0.14,
            thump: 1.3, orders: [[4, 0.5], [2, 0.35], [1, 0.15]], intake: 0.5, knock: 0.4,
            turbo: { whistle: 3000, gain: 0.09, bov: 0.06 }, pops: 0, tone: 600, bright: 1400 },
        { id: 'diesel_pickup', name: '直通柴油', short: 'PIPE DIESEL', kind: 'pulse', group: '柴油', fuel: 'diesel',
            desc: '皮卡 V8 柴油直通排气：嘶吼震耳，涡轮巨大。',
            banks: 2, bank: [0, 1, 0, 0, 1, 0, 1, 1], pipe: 2.8, mech: 0.04, cyl: 8, cycle: 2, amp: [1, 0.85, 1, 0.85, 0.85, 1, 0.85, 1], idle: 700, redline: 3800,
            body: [[70, 2, 1], [150, 2.5, 0.8], [330, 3, 0.45], [800, 3, 0.18]], decay: 0.011, grit: 0.55, rough: 0.2,
            thump: 1.3, orders: [[4, 0.45], [2, 0.3], [1, 0.1]], intake: 0.6, knock: 0.5,
            turbo: { whistle: 3800, gain: 0.14, bov: 0.1 }, jake: 0.4, pops: 0, tone: 800, bright: 2000 },
        { id: 'diesel_truck', name: '重卡柴油', short: 'BIG RIG', kind: 'pulse', group: '柴油', fuel: 'diesel',
            desc: '重卡直列六缸：缓慢而庞大，带发动机制动咆哮。',
            pipe: 4.8, mech: 0.04, cyl: 6, cycle: 2, amp: [1, 0.96, 1, 0.95, 0.98, 0.94], idle: 600, redline: 2300,
            body: [[55, 2, 1], [120, 2.5, 0.7], [260, 3, 0.35], [600, 3, 0.1]], decay: 0.014, grit: 0.45, rough: 0.15,
            thump: 1.4, orders: [[3, 0.5], [1.5, 0.3], [0.5, 0.1]], intake: 0.55, knock: 0.35,
            turbo: { whistle: 2600, gain: 0.1, bov: 0.03 }, jake: 0.9, pops: 0, tone: 550, bright: 1200 },
        { id: 'vtwin', name: 'V 型双缸', short: 'V-TWIN', kind: 'pulse', group: '经典',
            desc: '大排量 45 度 V 型双缸：错拍的土豆律动。',
            banks: 2, pipe: 1.8, cyl: 2, cycle: 2, fire: [0, 0.4375], amp: [1, 0.9], idle: 900, redline: 5800,
            body: [[70, 2, 1], [150, 2.5, 0.8], [330, 3, 0.4], [800, 3, 0.1]], decay: 0.012, grit: 0.35, rough: 0.25,
            thump: 1.3, orders: [[1, 0.4], [0.5, 0.35], [2, 0.2]], intake: 0.4, knock: 0.15, pops: 0.7, tone: 700, bright: 1800 },
        { id: 'ev_pulse', name: '电驱脉冲', short: 'EV PULSE', kind: 'tonal', group: '电动', source: 'speed',
            desc: '电驱：随车速上升的和弦声。',
            idle: 0, redline: 12000,
            layers: [[0.5, 0.3], [1, 0.5], [1.5, 0.25], [2, 0.3], [3, 0.12]], fm: 0.004,
            whine: { f0: 400, f1: 3200, gain: 0.05 }, noise: { gain: 0.05, f0: 200, f1: 1200, q: 0.7 },
            hum: 55, tone: 2500, bright: 3500 },
        { id: 'turbine', name: '喷气涡轮', short: 'TURBINE', kind: 'tonal', group: '电动', source: 'rpm',
            desc: '燃气涡轮起转：气流呼啸之上的攀升啸叫。',
            idle: 2000, redline: 12000,
            layers: [[8.6, 0.15], [13.2, 0.1], [0.5, 0.25], [1, 0.12]], fm: 0.002,
            whine: { f0: 1800, f1: 6500, gain: 0.08 }, noise: { gain: 0.6, f0: 150, f1: 2500, q: 0.5 },
            hum: 40, tone: 2200, bright: 4000 },
    ];
    /*
     * Per-sound tuning controls (factor 0..2 in steps of 0.25, 1 = as designed). Stored per
     * profile; applied by synth.js tuneProfile(). 'for' limits a control to some profiles.
     */
    var TUNE = [
        { key: 'pops', name: '回火爆裂', desc: '松油门时的排气噼啪声' },
        { key: 'bangs', name: '放炮', desc: '换挡与断油时的回火放炮' },
        { key: 'bass', name: '排气低频', desc: '排气的厚重与下潜' },
        { key: 'rasp', name: '嘶吼', desc: '排气的粗粝与明亮度' },
        { key: 'lope', name: '怠速抖动', desc: '怠速不均匀的律动' },
        { key: 'intake', name: '进气咆哮', desc: '负荷下进气呼啸声' },
        { key: 'turbo', name: '涡轮啸叫', desc: '涡轮起压啸叫（超 100 % 加装涡轮）' },
        { key: 'bov', name: '泄压阀', desc: '增压时关油门的泄压声' },
        { key: 'pipe', name: '排气共鸣', desc: '排气管的共振与嗡鸣' },
        { key: 'whine', name: '啸叫', desc: '机械增压/电机啸叫' },
        { key: 'clatter', name: '柴油敲击', desc: '喷油敲击声，怠速最明显' },
        { key: 'brake', name: '发动机制动', desc: '松油门时柴油压缩制动声', for: function (p) { return p.fuel === 'diesel'; } },
    ];
    var TONAL_TUNE = ['bass', 'rasp', 'whine'];
    var TUNE_STEP = 0.25, TUNE_MAX = 2;
    /** Controls that apply to a profile. */
    function tuneKeys(p) {
        return TUNE.filter(function (c) {
            if (p.kind === 'tonal') return TONAL_TUNE.indexOf(c.key) >= 0;
            return !c.for || c.for(p);
        });
    }
    /** Clean a stored tuning: known keys only, 0..2 in 0.25 steps, defaults (1) dropped. */
    function cleanTune(p, t) {
        var out = {};
        if (!t || typeof t !== 'object') return out;
        tuneKeys(p).forEach(function (c) {
            var v = t[c.key];
            if (typeof v !== 'number' || !isFinite(v)) return;
            v = Math.round(Math.max(0, Math.min(TUNE_MAX, v)) / TUNE_STEP) * TUNE_STEP;
            if (v !== 1) out[c.key] = v;
        });
        return out;
    }
    var BY_ID = {};
    PROFILES.forEach(function (p) { BY_ID[p.id] = p; });
    function get(id) { return BY_ID[id] || PROFILES[0]; }
    function index(id) { for (var i = 0; i < PROFILES.length; i++) if (PROFILES[i].id === id) return i; return 0; }
    function step(id, d) { var i = index(id), n = PROFILES.length; return PROFILES[((i + d) % n + n) % n].id; }
    /** Short technical line for lists: "6 cyl - 7000 rpm". */
    function spec(p) {
        if (p.kind === 'tonal') return (p.source === 'speed' ? '跟随车速' : '跟随转速') + ' - ' + p.group;
        return (p.cycle === 1 ? p.cyl + ' 转子' : p.cyl + ' 缸') + (p.fuel === 'diesel' ? ' 柴油' : '') + ' - ' + p.redline + ' rpm';
    }
    return { PROFILES: PROFILES, DEFAULT: 'inline6', get: get, index: index, step: step, spec: spec,
        TUNE: TUNE, TUNE_STEP: TUNE_STEP, TUNE_MAX: TUNE_MAX, tuneKeys: tuneKeys, cleanTune: cleanTune };
});
