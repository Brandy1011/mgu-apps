'use strict';
/*
 * Active Sound - active sound design for iDrive 7 (MGU).
 *
 * The real engine speed and torque drive a virtual engine: 21 synthesized engine sounds
 * (inline-6, V8, V10, V12, rotary, boxer, six diesels, electric, turbine ...), each tunable
 * (pops, bangs, bass, rasp, turbo, blow-off, engine brake ...). The sound is made
 * where a speaker can be reached:
 *   - Phone (default): the phone page (QR code) synthesizes the sound and plays it; with
 *     CarPlay or Bluetooth audio it comes out of the car speakers.
 *   - Head unit: live PCM through the Equalizer DSP into aplay / ffmpeg (default ALSA device),
 *     only where those players exist; BMW audio routing is never changed.
 * Read-only vehicle signals; nothing is written to the car.
 */
const fs = require('fs');
const path = require('path');
// Node 8 on the MGU ignores { recursive } and throws EEXIST for an existing folder
function mkdirp(dir) { if (fs.existsSync(dir)) return; mkdirp(path.dirname(dir)); try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const Car = require('./kit/car');
const E = require('./engines');
const M = require('./mapping');
const { LivePlayer, exportDrive, renderDrive } = require('./player');
const { HuRoute } = require('./hu_route');
const { OverlayOutput } = require('./overlay');
const { CarPlayMix } = require('./carplay_mix');
const { WebServer } = require('./web-server');
const { makeUi, PAGE, W, H } = require('./ui');

const OUTPUTS = ['phone', 'carplay', 'overlay', 'interrupt', 'car', 'both'];
const APP_CHANNELS = ['overlay', 'interrupt'];
const CHARACTERS = ['subtle', 'detailed'];
const VOLUME_STEP = 0.05;
const CONFIG_FILE = 'active-sound.json';
const MIX_LEVELS = [0, 6, 12, 18, 24];     // CarPlay mix level in dB (setup row and config)

function loadConfig(dir, log) {
    const cfg = { profile: E.DEFAULT, on: false, volume: 0.6, output: 'phone',
        realRedline: M.DEFAULTS.realRedline, maxTorque: M.DEFAULTS.maxTorque, tune: {}, character: 'subtle', mixDb: 12 };
    try {
        const v = JSON.parse(fs.readFileSync(path.join(dir, CONFIG_FILE), 'utf8'));
        if (v && typeof v === 'object') {
            if (typeof v.profile === 'string' && E.PROFILES.some((p) => p.id === v.profile)) cfg.profile = v.profile;
            if (typeof v.on === 'boolean') cfg.on = v.on;
            if (typeof v.volume === 'number' && v.volume >= 0 && v.volume <= 1) cfg.volume = v.volume;
            if (OUTPUTS.indexOf(v.output) >= 0) cfg.output = v.output;
            if (CHARACTERS.indexOf(v.character) >= 0) cfg.character = v.character;
            if (M.REAL_REDLINES.indexOf(v.realRedline) >= 0) cfg.realRedline = v.realRedline;
            if (MIX_LEVELS.indexOf(v.mixDb) >= 0) cfg.mixDb = v.mixDb;
            if (M.MAX_TORQUES.indexOf(v.maxTorque) >= 0) cfg.maxTorque = v.maxTorque;
            if (v.tune && typeof v.tune === 'object') {
                E.PROFILES.forEach((p) => {
                    const t = E.cleanTune(p, v.tune[p.id]);
                    if (Object.keys(t).length) cfg.tune[p.id] = t;
                });
            }
        }
    } catch (e) { if (e.code !== 'ENOENT') log.warn('config: ' + e.message); }
    return cfg;
}
function saveConfig(dir, cfg, log) {
    const file = path.join(dir, CONFIG_FILE), tmp = file + '.tmp-' + process.pid;
    try { mkdirp(dir); fs.writeFileSync(tmp, JSON.stringify(cfg)); fs.renameSync(tmp, file); }
    catch (e) { log.warn('config save: ' + e.message); }
}

mgu.run({
    async start(ctx) {
        const log = ctx.log;
        const cfg = loadConfig(ctx.dataDir, log);
        const car = new Car(ctx, ['rpm', 'speed', 'torque', 'accel'], { pollMs: 3000 });
        const ui = makeUi(G);
        let page = PAGE.SOUND, notice = null, noticeAt = 0, dirty = true;
        let target = { running: false, rpm: 0, load: 0, reason: '启动中', demo: false };
        let exporting = false, exportText = '';
        let huRetryAt = 0, huStopAt = 0, ovRetryAt = 0, ovStopAt = 0;

        const say = (text) => { notice = text; noticeAt = Date.now(); dirty = true; };
        const profile = () => E.get(cfg.profile);
        const tuneOf = (id) => cfg.tune[id || cfg.profile] || {};
        const save = () => { saveConfig(ctx.dataDir, cfg, log); dirty = true; };
        // head-unit output only where a player exists; otherwise the phone is the output, whatever is stored
        let huBackend = null;
        // overlay needs only BMW's player; the PCM route needs the helper tool
        const output = () => (APP_CHANNELS.indexOf(cfg.output) >= 0 || cfg.output === 'carplay' ? (ctx.signals ? cfg.output : 'phone') : huBackend || cfg.output === 'phone' ? cfg.output : 'phone');
        const wantsHu = () => output() === 'car' || output() === 'both';
        // demo data (no car answering) only makes a sound when the user asked for demo data
        const demoAudible = () => ctx.settings.get('demo') === 'on';
        const sounding = () => cfg.on && target.running && (!target.demo || demoAudible());

        const route = ctx.signals ? new HuRoute(ctx.signals, { dataDir: ctx.dataDir }) : null;
        let huTest = { busy: false, text: '' };
        const player = new LivePlayer({ profile: profile(), tune: tuneOf(), route, log, onState: (s) => {
            if (s.status === 'error') say('车机音频：' + s.detail);
            log.info('head unit audio ' + s.status + (s.detail ? ': ' + s.detail : ''));
            dirty = true;
        } });
        player.setCharacter(cfg.character);
        huBackend = player.backend();
        // BMW app channels: 'overlay' (on top of the media; muted by the car while CarPlay plays) and 'interrupt'
        // (announcement channel, test whether it sounds over CarPlay)
        const appChannel = (name, instance, source) => ctx.signals ? new OverlayOutput(ctx.signals, (n) => player.synth.renderS16(n), { log, instance, source,
            // loud and detailed on purpose: the test must be audible over CarPlay music
            testWav: (rate) => renderDrive(E.get('diesel6'), { seconds: 6, rate, character: 'detailed', volume: 1 }),
            report: (r) => { r.channel = name; try { fs.writeFileSync(path.join(ctx.dataDir, 'active-sound-' + name + '-report.json'), JSON.stringify(r, null, 1)); } catch (e) { log.warn(name + ' report: ' + e.message); } },
            onState: (s) => {
            if (s.status === 'error') {
                say((name === 'overlay' ? '叠加通道：' : '插播通道：') + s.detail);
                // the player refused every input: do not hammer it every 15 s
                if (/未播放任何输入|未被接受|测试片段/.test(s.detail)) ovRetryAt = Date.now() + 5 * 60000;
            }
            log.info(name + ' ' + s.status + (s.detail ? ': ' + s.detail : ''));
            dirty = true;
        } }) : null;
        // Engine mixed into the CarPlay music by the Equalizer's CarPlay filter (DSP service >= 0.4.0)
        let dspClient = null; try { dspClient = require('./kit/dsp-client'); } catch (_) { /* older kit */ }
        const cpMix = ctx.signals ? new CarPlayMix((n) => player.synth.renderS16(n), { log, gainDb: () => cfg.mixDb, request: dspClient && dspClient.request,
            onState: (s) => {
                if (s.status === 'error') say('CarPlay 混音：' + s.detail);
                log.info('carplay mix ' + s.status + (s.detail ? ': ' + s.detail : ''));
                dirty = true;
            } }) : null;
        let cpRetryAt = 0;
        const channels = { overlay: appChannel('overlay', 'OapGenericOverlay', 'OAPGenericOverlay'), interrupt: appChannel('interrupt', 'OapGenericInterrupt', 'OAPGenericInterrupt') };
        log.info('Active Sound: head unit player ' + (huBackend ? huBackend.name + ' ' + huBackend.bin : 'not found (aplay/ffmpeg missing)'));

        const actions = {
            toggle: () => { cfg.on = !cfg.on; save(); say(cfg.on ? '声浪已开启：' + profile().name : '声浪已关闭'); },
            pick: (id) => {
                if (!E.PROFILES.some((p) => p.id === id)) throw new Error('未知发动机');
                if (cfg.profile === id) return;
                cfg.profile = id; player.setProfile(profile(), tuneOf()); save(); say(profile().name);
            },
            /** Set tuning values for the current engine: { key: 0..2 }. */
            tune: (values) => {
                const p = profile(), merged = Object.assign({}, tuneOf(), values);
                const t = E.cleanTune(p, merged);
                if (Object.keys(t).length) cfg.tune[p.id] = t; else delete cfg.tune[p.id];
                player.setTune(t); save();
            },
            tuneStep: (key, d) => {
                const cur = tuneOf()[key] === undefined ? 1 : tuneOf()[key];
                actions.tune({ [key]: Math.max(0, Math.min(E.TUNE_MAX, cur + d * E.TUNE_STEP)) });
            },
            tuneReset: () => { delete cfg.tune[cfg.profile]; player.setTune(null); save(); say(profile().name + '：调校已重置'); },
            next: () => actions.pick(E.step(cfg.profile, 1)),
            prev: () => actions.pick(E.step(cfg.profile, -1)),
            volume: (v) => { cfg.volume = Math.round(Math.max(0, Math.min(1, v)) * 20) / 20; save(); },
            volUp: () => actions.volume(cfg.volume + VOLUME_STEP),
            volDown: () => actions.volume(cfg.volume - VOLUME_STEP),
            nextOutput: () => {
                const usable = OUTPUTS.filter((o) => o === 'phone' || (APP_CHANNELS.indexOf(o) >= 0 || o === 'carplay' ? !!ctx.signals : !!huBackend));
                cfg.output = usable[(usable.indexOf(output()) + 1) % usable.length]; huRetryAt = 0; ovRetryAt = 0; save();
                if (cfg.output === 'carplay') say('车机经 CarPlay：混入 CarPlay 音乐——需在均衡器应用中开启 CarPlay 开关');
                if (cfg.output === 'overlay') say('车机叠加通道（测试）：BMW 应用通道叠加在媒体之上——CarPlay 播放时会静音');
                if (cfg.output === 'interrupt') say('车机插播通道（测试）：BMW 播报通道——可能会压低音乐');
            },
            nextCharacter: () => actions.character(cfg.character === 'subtle' ? 'detailed' : 'subtle'),
            character: (c) => {
                if (CHARACTERS.indexOf(c) < 0) throw new Error('未知声浪风格');
                cfg.character = c; player.setCharacter(c); save();
                say(c === 'subtle' ? '柔和：低阶发动机谐波垫底，如原厂 ASD' : '细腻：完整排气声浪');
            },
            huTest: () => {
                if (huTest.busy) return;
                if (!route) { huTest.text = '当前运行环境无法访问 AudioManager'; return; }
                huTest = { busy: true, text: '', lines: null }; dirty = true;
                const canProbe = !!huBackend && huBackend.route;
                route.discover(canProbe ? (d) => player.probe(d) : null).then((r) => {
                    const file = path.join(ctx.dataDir, 'active-sound-hu-report.json');
                    try { fs.writeFileSync(file, JSON.stringify(r, null, 1)); } catch (e) { log.warn('hu report: ' + e.message); }
                    const cand = r.candidates.map((c) => c.source + (c.present ? (c.available ? (c.endpoint ? (c.endpoint === 'ok' ? ' ok' : ' 端点失败') : ' 空闲') : ' 不可用') : ' 缺失')).join(', ');
                    huTest.text = (r.chosen ? '可用：' + r.chosen : '无可用音源') + ' (' + cand + ')' +
                        (r.frontInUse.length ? '；前扬声器正被占用：' + r.frontInUse.join(', ') : '') + (canProbe ? '' : '；未安装 mgu-sound-pcm');
                    // full result on the page (the row text is cut off): candidates, front sink, every source
                    huTest.lines = [
                        (r.chosen ? '可用：' + r.chosen : '无可用音源') + '  -  ' + cand + (canProbe ? '' : '  -  未安装 PCM Output 工具'),
                        '前扬声器：' + (r.frontSink ? (r.frontInUse.length ? '正被占用：' + r.frontInUse.join(', ') : '空闲') : '未找到 MediaSink_Front'),
                        '可用音源（' + r.sources.filter((x) => x.available).length + '/' + r.sources.length + '）：' +
                            r.sources.filter((x) => x.available).map((x) => x.name).join(', '),
                        '不可用：' + (r.sources.filter((x) => !x.available).map((x) => x.name).join(', ') || '-'),
                    ];
                    log.info('hu test: ' + huTest.text + ' - ' + r.sources.length + ' sources, report ' + file);
                }, (e) => { huTest.text = '测试失败：' + (e.message || e); }).then(() => { huTest.busy = false; dirty = true; });
            },
            nextMixLevel: () => { cfg.mixDb = MIX_LEVELS[(MIX_LEVELS.indexOf(cfg.mixDb) + 1) % MIX_LEVELS.length]; save(); say('CarPlay 混音电平 +' + cfg.mixDb + ' dB'); },
            nextRedline: () => { cfg.realRedline = M.nextIn(M.REAL_REDLINES, cfg.realRedline, 1); save(); },
            nextTorque: () => { cfg.maxTorque = M.nextIn(M.MAX_TORQUES, cfg.maxTorque, 1); save(); },
            exportWav: () => {
                if (exporting) return;
                exporting = true; exportText = ''; dirty = true;
                const p = profile();
                exportDrive(p, ctx.dataDir, tuneOf(p.id), cfg.character).then((r) => {
                    exportText = path.basename(r.file) + ' (' + Math.round(r.bytes / 1048576 * 10) / 10 + ' MB)';
                    log.info('WAV export ' + r.file + ' ' + r.bytes + ' bytes');
                    say('已保存 ' + path.basename(r.file));
                }, (e) => { exportText = '导出失败：' + e.message; log.warn('WAV export: ' + e.stack); })
                    .then(() => { exporting = false; dirty = true; });
            },
        };
        const safe = (fn) => () => { try { fn(); } catch (e) { say(String(e.message || e)); } dirty = true; };
        const a = {};
        Object.keys(actions).forEach((k) => { a[k] = safe(actions[k]); });
        a.pick = (id) => safe(() => actions.pick(id))();
        a.tuneStep = (key, d) => safe(() => actions.tuneStep(key, d))();

        // ---- phone link
        const server = new WebServer({
            state: () => {
                const d = car.data();
                return { ok: true, on: cfg.on, profile: cfg.profile, volume: cfg.volume, tune: tuneOf(), character: cfg.character,
                    rpm: Math.round(target.rpm), load: Math.round(target.load * 1000) / 1000,
                    running: target.running && (!target.demo || demoAudible()), demo: !!target.demo,
                    reason: target.reason, realRpm: typeof d.rpm === 'number' ? Math.round(d.rpm) : null,
                    speed: typeof d.speed === 'number' ? Math.round(d.speed) : null };
            },
            set: (body) => {
                if (typeof body.profile === 'string') actions.pick(body.profile);
                if (body.tuneReset === true) actions.tuneReset();
                if (typeof body.character === 'string' && body.character !== cfg.character) actions.character(body.character);
                if (body.tune && typeof body.tune === 'object' && !Array.isArray(body.tune)) actions.tune(body.tune);
                if (typeof body.volume === 'number' && isFinite(body.volume)) actions.volume(body.volume);
                if (typeof body.on === 'boolean' && body.on !== cfg.on) { cfg.on = body.on; save(); say(cfg.on ? '声浪已开启（手机）' : '声浪已关闭（手机）'); }
                return { ok: true, on: cfg.on, profile: cfg.profile, volume: cfg.volume, tune: tuneOf() };
            },
        }, log);
        try { server.start(); } catch (e) { log.warn('phone server: ' + e.message); }

        // ---- 20 Hz: car -> virtual engine -> head unit player
        let lastPhone = false;
        setInterval(() => {
            const d = car.data(), was = target.running;
            target = M.map(d, profile(), cfg);
            if (was !== target.running) dirty = true;
            const on = sounding();
            player.set(target.rpm, target.load, on, cfg.volume);
            const now = Date.now();
            // head unit overlay (BMW app channel on top of the media)
            if (cpMix) {
                if (output() === 'carplay' && on && !d.demo) {
                    if (!cpMix.playing() && now >= cpRetryAt) { cpRetryAt = now + 5000; cpMix.start(); }
                } else if (cpMix.playing()) cpMix.stop();
            }
            for (const name of APP_CHANNELS) {
                const ch = channels[name];
                if (!ch) continue;
                if (output() === name && on && !d.demo) {
                    ovStopAt = 0;
                    if (!ch.playing() && now >= ovRetryAt) { ovRetryAt = now + 15000; ch.start(); }
                } else if (ch.playing()) {
                    if (!ovStopAt) ovStopAt = now + 800;
                    else if (now >= ovStopAt) { ovStopAt = 0; ch.stop(); }
                }
            }
            if (wantsHu() && on && !d.demo) {
                huStopAt = 0;
                if (!player.playing() && now >= huRetryAt) { huRetryAt = now + 15000; player.start(); }
            } else if (player.playing()) {
                if (!huStopAt) huStopAt = now + 800;              // let the fade-out play
                else if (now >= huStopAt) { huStopAt = 0; player.stop(); }
            }
            const ph = server.phoneConnected();
            if (ph !== lastPhone) { lastPhone = ph; dirty = true; say(ph ? '手机已连接' : '手机已断开'); }
        }, 50);
        setInterval(() => server.poll(), 1000);

        function rows() {
            const d = car.data(), r = [];
            const real = target.running
                ? Math.round(d.rpm) + ' rpm  -  ' + (typeof d.speed === 'number' ? Math.round(d.speed) : '--') + ' km/h  -  ' +
                  (target.loadSource === 'torque' ? Math.round(d.torque) + ' Nm' : target.loadSource === 'accel' ? '负荷来自加速度' : '无扭矩信号')
                : target.reason;
            r.push({ name: target.demo ? '车辆（演示数据）' : '车辆', value: real, state: target.running ? (target.demo ? 'warn' : 'ok') : 'off' });
            r.push({ name: '声浪', value: !cfg.on ? '关' : sounding() ? '开 - 跟随发动机' : target.demo ? '开 - 演示数据时静音' : '开 - 等待发动机启动',
                state: !cfg.on ? 'off' : sounding() ? 'ok' : 'warn' });
            const ph = server.phoneConnected();
            if (output() === 'carplay') {
                const f = cpMix.stats.filter;
                r.push({ name: '车机（CarPlay 混音）', value: cpMix.playing()
                    ? (cpMix.detail || '运行中') + (f && f.mix_frames ? ' - 已混音 ' + Math.round(f.mix_frames / 48000) + ' 秒' : '')
                        + (f && f.mix_underruns ? '，' + f.mix_underruns + ' 处间断' : '')
                    : cpMix.detail || (sounding() ? '启动中' : '等待开启声浪与发动机启动'),
                    state: cpMix.status === 'error' ? 'bad' : f && f.mix_state === 2 ? 'ok' : 'warn' });
            }
            if (APP_CHANNELS.indexOf(output()) >= 0) {
                const overlay = channels[output()], st = overlay.stats, secs = (st.served / 48000).toFixed(0);
                r.push({ name: output() === 'overlay' ? '车机叠加通道' : '车机插播通道', value: overlay.playing()
                    ? (overlay.detail || '运行中') + ' - 播放器已读取 ' + secs + ' 秒' + (st.playerTime !== null ? '，播放器时间 ' + (st.playerTime / 1000).toFixed(0) + ' 秒' : '')
                    : overlay.detail || (sounding() ? '启动中' : '等待开启声浪与发动机启动'),
                    state: overlay.status === 'error' ? 'bad' : overlay.playing() && st.served > 0 ? 'ok' : 'warn' });
            }
            r.push({ name: '手机', value: output() !== 'phone' && output() !== 'both' ? '未使用（输出：' + output() + '）' : ph ? '已连接 - 声浪在手机上播放' : '未连接 - 见手机页',
                state: output() === 'car' ? 'off' : ph ? 'ok' : 'warn' });
            r.push({ name: '车机音频', value: !huBackend ? '请安装工具 Active Sound PCM Output' : !wantsHu() ? '未使用（输出：' + output() + '）' :
                player.playing() ? '正在通过 ' + huBackend.name + ' 播放（未确认扬声器）' : player.detail || '就绪（' + huBackend.name + '）',
                state: !wantsHu() ? 'off' : player.status === 'error' ? 'bad' : player.playing() ? 'ok' : 'warn' });
            return r;
        }
        function viewModel() {
            if (notice && Date.now() - noticeAt > 4000) notice = null;
            return {
                page, profile: profile(), on: cfg.on, volume: cfg.volume, cfg, output: output(), tune: tuneOf(),
                rpm: target.rpm, load: target.load, running: target.running, demo: target.demo,
                audible: sounding(), rows: rows(), notice,
                huAvailable: !!huBackend, huBackend: huBackend ? huBackend.name : '',
                exporting, exportText, huTest,
                phone: { link: server.url(), listening: server.listening, error: server.error, net: server.net,
                    port: server.port, connected: server.phoneConnected() },
            };
        }

        const open = (i) => { page = i; notice = null; dirty = true; };
        if (typeof ctx.onTab === 'function') ctx.onTab((i) => { if (i >= 0 && i < 5) open(i); });
        ctx.ui.onClick('BTN_TOGGLE', a.toggle);
        ctx.ui.onClick('BTN_NEXT', a.next);
        ctx.ui.onClick('BTN_PREV', a.prev);
        ctx.ui.onClick('BTN_VOLUP', a.volUp);
        ctx.ui.onClick('BTN_VOLDN', a.volDown);
        ctx.ui.onClick('BTN_PAGE', () => open((page + 1) % 5));
        ctx.ui.onClick('BTN_EXPORT', a.exportWav);
        ctx.ui.onClick('BTN_TUNE_RESET', a.tuneReset);
        ctx.ui.onClick('BTN_HU_TEST', a.huTest);
        // the page draws all of these itself: keep them out of BMW's button bar where the kit runs the
        // screen (otherwise the bar covers the page's bottom row); they stay for the other render paths
        if (typeof ctx.hideButton === 'function') {
            ['BTN_TOGGLE', 'BTN_NEXT', 'BTN_PREV', 'BTN_VOLUP', 'BTN_VOLDN', 'BTN_PAGE', 'BTN_EXPORT', 'BTN_TUNE_RESET', 'BTN_HU_TEST'].forEach((id) => ctx.hideButton(id));
        }

        let lastDraw = 0;
        ctx.loop('MAIN', 15, () => {
            const now = Date.now();
            const animate = page === PAGE.SOUND && target.running;
            if (!animate && !dirty && now - lastDraw < 1000) return undefined;
            dirty = false; lastDraw = now;
            return ctx.ui.image('MAIN_GFX', ui.draw(ctx.canvas(W, H), ctx.theme(), viewModel(), a));
        });
        log.info('Active Sound started: ' + cfg.profile + ', sound ' + (cfg.on ? 'on' : 'off') + ', output ' + cfg.output);
    },
});
