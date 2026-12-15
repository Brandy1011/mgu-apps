'use strict';
/**
 * Cluster Lyrics 0.1.4 - the lyrics of the song playing on the user's Spotify
 * account, on the iDrive screen and optionally in the instrument cluster's
 * map window (instead of the Waze map).
 *
 * Read-only towards Spotify and the car: one vehicle signal (speed) decides
 * whether the cluster may show text; nothing is written to any control unit.
 * All secondary views live inside MAIN (a second RHMI canvas state can fail
 * silently on this ID7 firmware, see Custom Cluster).
 */
const mgu = require('./kit/mgu');
const Car = require('./kit/car');
const G = require('./kit/gauges');
const { setImage } = require('./kit/record');
const font = require('./lyric_font.js');
const lrc = require('./lrc.js');
const { UplinkHttp } = require('./uplink_http.js');
const { CarNowPlaying } = require('./car_nowplaying.js');
const { QqLyrics } = require('./qq_lyrics.js');
const { NetEaseLyrics } = require('./netease_lyrics.js');
const { KugouLyrics } = require('./kugou_lyrics.js');
const { BiniLyrics } = require('./bini_lyrics.js');
const { toSimplified } = require('./simplify.js');
const { KombiLyrics, COLORS } = require('./kombi.js');
const { LyricsEngine } = require('./engine.js');
const { BackgroundStatus } = require('./background_status.js');
const { BootControl } = require('./boot_control.js');

const PAGES = ['NOW', 'SETUP', 'LOG'];
const LYRICS_TEXT = { idle: '等待歌曲', loading: '加载中…', synced: '已同步',
    plain: '只有未同步文本', instrumental: '纯音乐', none: '未找到歌词（QQ 音乐 / 网易云 / 酷狗 / Bini）',
    unreadable: '含无法显示的文字', error: '加载失败' };
const REASON_TEXT = { 'switched off': '已关闭', 'not signed in': '无播放信息', 'nothing playing': '未在播放',
    'paused': '已暂停', 'Spotify state too old': '播放信息过期', 'lyrics loading': '歌词加载中',
    'no live vehicle data': '无车辆数据', 'no fresh speed signal': '车速信号过期', 'vehicle moving': '行驶中隐藏' };
const IDLE_TEXT = { 'Waiting for Spotify': '等待播放', 'Spotify sign-in expired': '播放信息已过期',
    'Not signed in to Spotify': '无播放信息', 'Nothing is playing': '当前没有播放' };

const IMG_HEAD = 23411, IMG_LYRICS = 23412;   // pixel image ids, unique within this app
const HEAD_W = 1180, HEAD_H = 74, BOX_W = 1480, BOX_H = 190, BOX_BG = '#0a1018';
const ascii = (text) => String(text).replace(/[^\x20-\x7e]/g, '?');

function clock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
}

mgu.run({
    async start(ctx) {
        const { settings, log, ui } = ctx;
        const events = [];
        function note(message) {
            events.push(new Date().toISOString().slice(11, 19) + ' ' + message);
            if (events.length > 60) events.shift();
            log.info('lyrics: ' + message);
        }
        const http = new UplinkHttp(ctx.dataDir, log);
        const spotify = new CarNowPlaying(ctx.signals, log, () => { try { engine.kick(); } catch (e) {} });
        const lyrics = new QqLyrics(ctx.dataDir, http, log);
        const lyricsMid = new NetEaseLyrics(ctx.dataDir, http, log);
        const lyricsFallback = new KugouLyrics(ctx.dataDir, http, log);
        const lyricsLast = new BiniLyrics(ctx.dataDir, http, log);
        const kombi = new KombiLyrics(log, { trace: (m) => note('KOMBI ' + m) });
        const engine = new LyricsEngine({ spotify, lyrics, lyricsMid, lyricsFallback, lyricsLast, kombi, log });
        const car = new Car(ctx, ['speed'], { pollMs: 5000 });
        // Autostart: the process (and with it the KOMBI lyrics) runs without the app window.
        const background = new BackgroundStatus({ dir: ctx.dataDir, file: 'cluster-lyrics-background.json',
            version: (ctx.spec && ctx.spec.version) || '', startReason: ctx.app && ctx.app.startReason });
        const boot = new BootControl(settings);
        note('process started: reason=' + background.startReason +
            ', autostart=' + boot.autostartEnabled() +
            ', cluster at startup=' + boot.startedAutomatically);

        let page = spotify.signedIn() ? 'NOW' : 'SETUP', notice = '', signOutArmedUntil = 0;
        let lastState = '', lastDrawAt = 0, lastDelayMs = null;
        // MAIN's draw loop only runs while the screen is shown: that is the visibility signal
        // (it does not depend on an RHMI visibility event arriving).
        const mainVisible = () => Date.now() - lastDrawAt < 3000;

        function syncSettings() {
            const on = boot.active();
            const delayMs = Number(settings.get('offsetMs')) || 0;
            engine.configure({ kombiOn: on, kombiMode: settings.get('kombiMode') === 'always' ? 'always' : 'parked',
                offsetMs: delayMs });
            if (lastDelayMs !== null && delayMs !== lastDelayMs)
                note('Lyrics delay ' + lastDelayMs + ' -> ' + delayMs + ' ms (' +
                    (delayMs > 0 ? 'later' : delayMs < 0 ? 'earlier' : 'original timing') + ')');
            lastDelayMs = delayMs;
            kombi.configure({ accent: settings.get('accent'), showNext: settings.get('showNext') !== false,
                takeOverBmwMap: !!settings.get('takeOverBmwMap'),
                layoutMode: settings.get('layoutMode') === 'withWaze' ? 'withWaze' : 'exclusive',
                fontSizePct: Number(settings.get('kombiFontPct')) || 75,
                barX: Number(settings.get('barX')) || 0, barY: Number(settings.get('barY')) || 0,
                bgColor: settings.get('bgColor') || 'black',
                bgOpacity: settings.get('bgOpacity') });   // kombi defaults a missing/blank value to 90%, never 0
            // Without the switch the app does not even connect to the cluster renderer.
            if (on) kombi.start(); else kombi.close();
            engine.setActive(mainVisible() || on);
            updateButtons();
        }
        function updateButtons() {
            ui.text('BTN_KOMBI', '仪表歌词：' + (boot.active() ? '开' : '关'));
            ui.text('BTN_PAGE', page === 'NOW' ? '说明' : page === 'SETUP' ? '日志' : '正在播放');
            ui.text('BTN_ACTION', page === 'NOW' ? '重新加载歌词' : page === 'SETUP' ? '从 U 盘导入' :
                signOutArmedUntil > Date.now() ? '确认清除' : '清除缓存');
        }
        function showPage(name) {
            page = name; signOutArmedUntil = 0;
            updateButtons();
        }

        ui.onVisible((name, visible) => {
            if (name === 'MAIN' && visible) { background.seen(); showPage(spotify.signedIn() ? 'NOW' : 'SETUP'); }
        });
        ui.onClick('BTN_KOMBI', () => {
            const on = boot.toggle();
            note('KOMBI lyrics switched ' + (on ? 'on' : 'off') + ' manually (mode ' + settings.get('kombiMode') + ')');
        });
        ui.onClick('BTN_PAGE', () => showPage(PAGES[(PAGES.indexOf(page) + 1) % PAGES.length]));
        ui.onClick('BTN_ACTION', () => {
            if (page === 'NOW') {
                notice = engine.reloadLyrics() ? '已重新请求歌词。' : '当前没有播放。';
            } else if (page === 'SETUP') {
                const r = spotify.importFromUsb();
                notice = r.message;
                note('USB import: ' + r.message);
                if (r.ok) engine.kick();
            } else if (signOutArmedUntil > Date.now()) {
                spotify.signOut();
                const removed = lyrics.clearCache() + lyricsMid.clearCache() + lyricsFallback.clearCache() + lyricsLast.clearCache();
                signOutArmedUntil = 0;
                notice = '已清除 ' + removed + ' 条缓存歌词。';
                note('signed out; cache cleared');
            } else {
                signOutArmedUntil = Date.now() + 5000;
                notice = '5 秒内再按一次，清除车上缓存歌词。';
            }
            updateButtons();
        });
        settings.onChange((key) => {
            boot.onSettingsChanged(key);
            syncSettings();
        });
        syncSettings();

        const ticker = setInterval(() => {
            try {
                const d = car.data();
                const at = d.receivedAt && d.receivedAt.speed;
                engine.observeVehicle(typeof d.speed === 'number' ? d.speed : null,
                    typeof at === 'number' ? Date.now() - at : null, !!d.demo);
                engine.setActive(mainVisible() || boot.active());
                engine.tick();
                const state = (engine.track ? engine.track.title : '-') + ' | lyrics=' + engine.lyricsState +
                    (engine.lyricsSource ? '(' + engine.lyricsSource + ')' : '') +
                    ' | kombi=' + (engine.kombiReason || 'allowed') + (engine.pollError ? ' | error=' + engine.pollError : '');
                if (state !== lastState) { lastState = state; note(state); }
                // A 15 s heartbeat makes a running background process verifiable
                // even when no music is playing and none of its status values change.
                const renderStatus = kombi.status();
                background.update({ kombiOn: boot.active(),
                    configuredKombiOn: !!settings.get('kombiOn'),
                    autoStartOnBoot: boot.autostartEnabled(),
                    startedAutomatically: boot.startedAutomatically,
                    kombiMode: settings.get('kombiMode'),
                    signedIn: spotify.signedIn(), track: engine.track ? engine.track.title : null,
                    lyrics: engine.lyricsState, lyricsSource: engine.lyricsSource || '',
                    kombi: engine.kombiReason || 'allowed',
                    rendererReady: renderStatus.ready, rendererMapState: renderStatus.map.state,
                    pollError: engine.pollError || '', demoSpeed: !!d.demo,
                    heartbeat15s: Math.floor(Date.now() / 15000) });
                if (signOutArmedUntil && Date.now() >= signOutArmedUntil) { signOutArmedUntil = 0; updateButtons(); }
            } catch (e) { log.warn('lyrics tick: ' + (e && e.message || e)); }
        }, 250);
        process.once('exit', () => { clearInterval(ticker); engine.stop(); kombi.close(); });

        const drawnKeys = {};
        const measureBold = (text, size) => font.measure('bold', text, size);
        const measureRegular = (text, size) => font.measure('regular', text, size);
        function pixelText(id, key, w, h, background, paint) {
            if (drawnKeys[id] === key) return;
            const surface = font.surface(w, h, background);
            paint(surface);
            setImage(id, w, h, surface.d);
            drawnKeys[id] = key;
        }
        function header(cv, t, badge) {
            G.frame(cv, t, ['仪表歌词'], 0, [{ text: badge }]);
        }
        function renderNow(cv, t) {
            const track = engine.track;
            header(cv, t, !spotify.signedIn() ? '无播放信息' : track ? (track.playing ? '播放中' : '已暂停') : '待机');
            if (!track) {
                cv.text(IDLE_TEXT[engine.idleReason] || engine.idleReason || '当前没有播放', 48, 150, 34, t.text, { literal: true });
                cv.text('在手机上播放歌曲（CarPlay），歌词会显示在仪表底部。', 48, 200, 22, t.dim, { literal: true });
                if (engine.pollError) cv.text('最近错误：' + engine.pollError.slice(0, 90), 48, 250, 20, t.warn, { literal: true });
            } else {
                // Song text needs umlauts and accents, which the kit's fonts do not have: it is drawn
                // with this app's own font into two pixel images that change only when the text does.
                const title = font.supported(toSimplified(track.title)).text, artist = font.supported(toSimplified(track.artist)).text;
                pixelText(IMG_HEAD, title + '\n' + artist + '\n' + t.bg, HEAD_W, HEAD_H, t.bg, (s) => {
                    const head = lrc.fit(title, HEAD_W - 8, 1, [34, 30, 26], measureBold);
                    const sub = lrc.fit(artist, HEAD_W - 8, 1, [24], measureRegular);
                    font.draw(s, 'bold', head.lines[0] || '', 0, 34, head.size, t.text);
                    font.draw(s, 'regular', sub.lines[0] || '', 0, 66, 24, t.dim);
                });
                cv.image(IMG_HEAD, 48, 66, HEAD_W, HEAD_H);
                const timing = engine.timing();
                const pos = Math.max(0, timing.trackMs);  // real song position, NOT delayed lyric time
                cv.text('歌曲 ' + clock(pos) + ' / ' + clock(track.durationMs),
                    1552, 98, 22, t.dim, { align: 'right', literal: true });
                const signedDelay = (timing.delayMs > 0 ? '+' : '') + timing.delayMs + ' ms';
                cv.text('歌词 ' + clock(Math.max(0, timing.lyricMs)) + '  |  延迟 ' + signedDelay,
                    1552, 131, 19, timing.delayMs ? t.text : t.dim, { align: 'right', literal: true });
                cv.fillRect(48, 156, 1504, 3, t.track);
                if (track.durationMs) cv.fillRect(48, 156, Math.round(1504 * Math.min(1, pos / track.durationMs)), 3, t.text);
                // The same two lines the cluster shows.
                const f = engine.frame();
                cv.roundRect(48, 180, 1504, 210, 14, BOX_BG);
                if (f) {
                    const accent = COLORS[settings.get('accent')] || COLORS.white;
                    const next = settings.get('showNext') !== false ? f.next : '';
                    pixelText(IMG_LYRICS, (f.gap ? '\u0000' : f.current) + '\n' + next + '\n' + accent, BOX_W, BOX_H, BOX_BG, (s) => {
                        if (f.gap) font.draw(s, 'bold', '\u266A', BOX_W / 2, 96, 44, '#93a1b0', { align: 'center' });
                        else {
                            const cur = lrc.fit(f.current, BOX_W - 40, 1, [46, 40, 34, 28, 24], measureBold);
                            font.draw(s, 'bold', cur.lines[0] || '', BOX_W / 2, 92, cur.size, accent, { align: 'center' });
                        }
                        if (next) {
                            const nx = lrc.fit(next, BOX_W - 40, 1, [26, 22, 18], measureRegular);
                            font.draw(s, 'regular', nx.lines[0] || '', BOX_W / 2, 160, nx.size, '#93a1b0', { align: 'center' });
                        }
                    });
                    cv.image(IMG_LYRICS, 60, 190, BOX_W, BOX_H);
                } else {
                    cv.text('歌词：' + (LYRICS_TEXT[engine.lyricsState] || engine.lyricsState), 800, 292, 26, t.dim,
                        { align: 'center', literal: true });
                }
            }
            const k = kombi.status();
            // "shown" only when the renderer itself reports the map window as shown.
            const shown = k.visible && k.map.state === 'shown';
            const kombiText = !boot.active() ? '关' : engine.kombiReason ? '隐藏 - ' + (REASON_TEXT[engine.kombiReason] || engine.kombiReason) :
                !k.ready ? '仪表渲染未连接' : !k.supported ? '地图窗口不支持' :
                shown ? '已显示在地图窗口' : '已请求 - 地图窗口 ' + (k.map.state || '?') +
                    (k.map.holder ? '（被 ' + k.map.holder + ' 占用）' : '');
            cv.text('仪表：' + kombiText, 48, 430, 21, shown ? '#2fd27a' : t.dim, { literal: true });
            cv.text('模式：' + settings.display('kombiMode') + '  |  延迟：' + settings.display('offsetMs') +
                '  |  网络：' + http.status(), 48, 464, 19, t.dim, { literal: true });
            if (notice) cv.text(notice.slice(0, 110), 48, 498, 19, t.warn, { literal: true });
        }
        function renderSetup(cv, t) {
            header(cv, t, '说明');
            const net = http.status(), k = kombi.status();
            const ok = '#2fd27a';
            cv.text('1  网络（商店上行）：' + net, 48, 96, 23, net === 'ROUTED' ? ok : t.warn, { literal: true });
            cv.text('在应用商店 > 设置 > Wi-Fi 里连手机热点；连好后重装本应用。',
                80, 126, 18, t.dim, { literal: true });
            const sign = spotify.signedIn() ? '已收到车机播放信息' : '暂无播放信息（播放歌曲后自动获取）';
            cv.text('2  播放信息：' + sign, 48, 172, 23, spotify.signedIn() ? ok : t.warn, { literal: true });
            cv.text('来自车机/CarPlay，不用登录、不用 Premium。', 80, 202, 18, t.dim, { literal: true });
            cv.text('3  歌词源：QQ 音乐优先，网易云其次，酷狗、Bini 兜底（不是每首都有）。', 48, 256, 23, t.text, { literal: true });
            const cluster = !settings.get('kombiOn') ? '已关闭（点“仪表歌词”按钮打开）' : !k.ready ? '仪表渲染未连接' :
                !k.supported ? '地图窗口 ' + JSON.stringify(k.mapSize) + ' 不支持' : '渲染就绪，地图窗口 ' + (k.map.state || '空闲');
            cv.text('4  仪表：' + cluster, 48, 312, 23, settings.get('kombiOn') && k.supported ? ok : t.text, { literal: true });
            cv.text('位置、字号、背景、字体颜色在应用设置里改，改完即时生效。',
                80, 342, 18, t.dim, { literal: true });
            if (spotify.lastError || http.lastError) cv.text('最近错误：' + String(spotify.lastError || http.lastError).slice(0, 100), 48, 430, 20, t.warn, { literal: true });
            if (notice) cv.text(notice.slice(0, 110), 48, 480, 21, t.warn, { literal: true });
        }
        function renderLog(cv, t) {
            header(cv, t, '日志');
            const k = kombi.status();
            cv.text('渲染器：' + (k.ready ? '已连接 ' + k.backend : '离线') + '  |  地图：' + (k.map.state || '-') +
                (k.map.holder ? ' 占用=' + k.map.holder : '') + '  |  已上传：' + k.uploadedKb + ' KB' +
                (k.lastRefused ? '  |  被拒：' + k.lastRefused.slice(0, 40) : ''), 48, 84, 19, t.dim, { literal: true });
            cv.text('下次开机自启：' + (boot.autostartEnabled() ? '开' : '关') +
                '  |  本次：' + (boot.active() ? '开' : '关') +
                '  |  启动原因：' + ascii(background.startReason).slice(0, 28),
                48, 114, 18, t.dim, { literal: true });
            const lines = events.slice(-12);
            if (!lines.length) cv.text('暂无日志。', 48, 160, 21, t.dim, { literal: true });
            lines.forEach((line, i) => {
                cv.text(ascii(line).slice(0, 130), 48, 154 + i * 25, 18,
                    /refused|error|expired/i.test(line) ? t.warn : t.text, { literal: true });
            });
            if (notice) cv.text(notice.slice(0, 110), 48, 506, 19, t.warn, { literal: true });
        }

        updateButtons();
        ctx.loop('MAIN', 4, async () => {
            lastDrawAt = Date.now();
            const t = ctx.theme();
            const cv = ctx.canvas(1600, 520).clear(t.bg);
            try {
                if (page === 'SETUP') renderSetup(cv, t);
                else if (page === 'LOG') renderLog(cv, t);
                else renderNow(cv, t);
            } catch (e) {
                cv.clear(t.bg);
                cv.text('仪表歌词 / 显示错误', 48, 100, 30, t.warn, { literal: true });
                cv.text(String(e && e.message || e).slice(0, 100), 48, 150, 21, t.text, { literal: true });
            }
            await ui.image('MAIN_GFX', cv);
        });
    }
});
