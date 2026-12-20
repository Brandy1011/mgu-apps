'use strict';
/*
 * 在线无损音乐: search Kugou/Kuwo/Migu over the phone hotspot, download the
 * true FLAC (byte-verified), cache it, and play it through BMW's MediaPlayer
 * inside the head unit - no wireless CarPlay AAC re-encode in the path.
 * Search input is by phone QR companion (no Chinese keyboard in the car)
 * plus preset chips and the cache/queue lists on the car screen.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const { setImage } = require('./kit/record');
const font = require('./font');
const qrcode = require('./qr_vendor');
const { Uplink } = require('./uplink');
const { Sources, matchKey, fits } = require('./sources');
const { fetchPlaylist } = require('./spotify');
const { Player } = require('./player');
const { Companion } = require('./companion');

const W = 1600, H = 520;
const IMG_LIST = 23421;
const LIST_W = 1504, LIST_H = 330, ROW_H = 55, ROWS = 6;
const CACHE_CAP = 768 * 1024 * 1024;
const PRESETS = ['浅影阿', '古风', '红昭愿', '牵丝戏', '赤伶', '周杰伦', '林俊杰', '邓紫棋'];

const clock = s => { s = Math.max(0, Math.round(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const mb = n => (n / 1048576).toFixed(0) + 'MB';

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const cacheDir = path.join(ctx.dataDir, 'cache');
        try { fs.mkdirSync(cacheDir, { recursive: true }); } catch (_) {}
        const uplink = new Uplink(ctx.dataDir, log);
        const sources = new Sources(uplink, ctx.dataDir, log);
        const player = new Player(ctx.signals, log);

        let page = 'LIST';            // LIST | PHONE
        let mode = 'RESULTS';         // RESULTS | QUEUE | CACHE | SPOTIFY
        let results = [], queue = [], currentIdx = -1;
        let notice = '', noticeUntil = 0, busy = '';
        let download = null;          // { title, source, got, total }
        let fallback = null;          // Spotify track with no lossless: phone deep-link
        let listPage = 0;
        const say = text => { notice = text; noticeUntil = Date.now() + 8000; };

        /* ---------- cache index ---------- */
        const indexFile = path.join(cacheDir, 'index.json');
        let cacheIndex = [];
        try { cacheIndex = JSON.parse(fs.readFileSync(indexFile, 'utf8')) || []; } catch (_) {}
        const saveIndex = () => { try { fs.writeFileSync(indexFile, JSON.stringify(cacheIndex)); } catch (_) {} };
        const cacheKey = item => matchKey(item.title) + '|' + matchKey(item.artist);
        function cacheFind(item) {
            const hit = cacheIndex.find(e => e.key === cacheKey(item));
            if (hit && fs.existsSync(path.join(cacheDir, hit.file))) return hit;
            return null;
        }
        function cacheAdd(item, file, info) {
            cacheIndex = cacheIndex.filter(e => e.key !== cacheKey(item));
            cacheIndex.push({ key: cacheKey(item), title: item.title, artist: item.artist,
                duration: item.duration, file: path.basename(file), bytes: info.bytes,
                source: info.source, bits: info.bits, rate: info.rate, at: Date.now() });
            // evict oldest beyond the cap, never the playing track
            let total = cacheIndex.reduce((n, e) => n + (e.bytes || 0), 0);
            cacheIndex.sort((a, b) => a.at - b.at);
            while (total > CACHE_CAP && cacheIndex.length > 1) {
                const victim = cacheIndex[0];
                if (queue[currentIdx] && cacheKey(queue[currentIdx]) === victim.key) break;
                total -= victim.bytes || 0;
                try { fs.unlinkSync(path.join(cacheDir, victim.file)); } catch (_) {}
                cacheIndex.shift();
            }
            saveIndex();
        }

        /* ---------- Spotify web playlist ---------- */
        const spotifyFile = path.join(ctx.dataDir, 'spotify-playlist.json');
        let spotify = { name: '', tracks: [] };
        try { spotify = JSON.parse(fs.readFileSync(spotifyFile, 'utf8')) || spotify; } catch (_) {}
        if (!Array.isArray(spotify.tracks)) spotify.tracks = [];
        async function spotifySync(url) {
            busy = '正在同步 Spotify 歌单…';
            try {
                spotify = await fetchPlaylist(uplink, url);
                try { fs.writeFileSync(spotifyFile, JSON.stringify(spotify)); } catch (_) {}
                mode = 'SPOTIFY'; listPage = 0; page = 'LIST';
                say('已同步「' + spotify.name + '」' + spotify.tracks.length + ' 首');
                return { name: spotify.name, tracks: spotify.tracks };
            } finally { busy = ''; }
        }
        // Resolve a Spotify track (title/artist only) to a true-FLAC candidate
        // from Kugou/Kuwo/Migu. Strict title+artist+duration fit, else null.
        async function resolveSpotify(item) {
            const found = await sources.search(item.title + ' ' + item.artist);
            return found.find(c => fits(c, item.title, item.artist, item.duration)) || null;
        }

        /* ---------- search / queue / play ---------- */
        async function search(keyword) {
            busy = '正在搜索「' + keyword + '」…';
            try {
                results = await sources.search(keyword);
                mode = 'RESULTS'; listPage = 0; page = 'LIST';
                say(results.length ? '找到 ' + results.length + ' 首，点一首播放' : '没有找到无损');
                return results;
            } catch (e) {
                say('搜索失败：' + (e.message || e));
                throw e;
            } finally { busy = ''; }
        }
        function enqueue(item, playNow) {
            const existing = queue.findIndex(q => cacheKey(q) === cacheKey(item));
            let idx = existing;
            if (idx < 0) { queue.push(item); idx = queue.length - 1; }
            if (playNow) playAt(idx);
            else say('已加入队列：' + item.title);
            return idx;
        }
        let playToken = 0;
        async function playAt(idx) {
            if (idx < 0 || idx >= queue.length) return;
            const token = ++playToken;
            currentIdx = idx;
            let item = queue[idx];
            try {
                if (item.spotify && !item.hash && !item.rid && !item.contentId) {
                    busy = '正在找无损：' + item.title;
                    const cand = await resolveSpotify(item);
                    if (token !== playToken) return;
                    if (!cand) {
                        // No true FLAC: fall back to Spotify lossy on the phone
                        // (full song via Spotify app -> CarPlay). The car cannot
                        // open the phone app, so the companion page shows a
                        // one-tap button; librespot/Web SDK do not fit the
                        // head unit (binary size, OAuth redirect, iOS Safari).
                        fallback = item;
                        say('没有无损，手机扫码页点「Spotify 兜底播放」');
                        busy = '';
                        updateButtons();
                        return;
                    }
                    item = queue[idx] = cand;
                }
                let hit = cacheFind(item);
                if (!hit) {
                    busy = '正在下载无损：' + item.title;
                    const file = path.join(cacheDir,
                        crypto.createHash('md5').update(cacheKey(item)).digest('hex') + '.flac');
                    const info = await sources.download(item, file, (source, got, total) => {
                        download = { title: item.title, source, got, total };
                    });
                    download = null;
                    if (token !== playToken) return;
                    cacheAdd(item, file, info);
                    hit = cacheFind(item);
                    say('已下载 ' + info.source + ' FLAC ' + info.bits + 'bit/' +
                        (info.rate / 1000) + 'kHz ' + mb(info.bytes));
                }
                fallback = null;
                busy = '正在播放：' + item.title;
                await player.play(path.join(cacheDir, hit.file), item.duration || hit.duration);
                if (token !== playToken) return;
                busy = '';
                prefetchNext();
            } catch (e) {
                download = null; busy = '';
                if (token === playToken) say('播放失败：' + (e.message || e));
                log.warn('[lossless] play: ' + (e.message || e));
            }
            updateButtons();
        }
        let prefetching = false;
        async function prefetchNext() {
            const next = queue[currentIdx + 1];
            if (!next || prefetching || next.spotify || cacheFind(next)) return;
            prefetching = true;
            try {
                const file = path.join(cacheDir,
                    crypto.createHash('md5').update(cacheKey(next)).digest('hex') + '.flac');
                const info = await sources.download(next, file, null);
                cacheAdd(next, file, info);
                log.info('[lossless] prefetched ' + next.title);
            } catch (e) { log.warn('[lossless] prefetch: ' + (e.message || e)); }
            prefetching = false;
        }
        player.onEnded = err => {
            if (err) say(err.message);
            if (currentIdx + 1 < queue.length) playAt(currentIdx + 1);
            else { currentIdx = -1; updateButtons(); }
        };
        async function togglePlay() {
            if (player.playing) await player.pause();
            else if (player.paused) await player.resume();
            else if (queue.length) playAt(currentIdx >= 0 ? currentIdx : 0);
            updateButtons();
        }
        function control(cmd) {
            if (cmd === 'prev') playAt(Math.max(0, currentIdx - 1));
            else if (cmd === 'next') playAt(Math.min(queue.length - 1, currentIdx + 1));
            else if (cmd === 'play') togglePlay();
        }

        /* ---------- phone companion ---------- */
        const companion = new Companion({
            search: q => search(q),
            play: index => {
                const item = results[index];
                if (!item) throw new Error('结果已过期，重新搜索');
                enqueue(item, true);
            },
            control,
            spotify: () => ({ name: spotify.name, tracks: spotify.tracks }),
            spotifySync: url => spotifySync(url),
            spotifyPlay: async index => {
                const item = spotify.tracks[index];
                if (!item) throw new Error('歌单已过期，重新同步');
                enqueue(item, true);
            },
            spotifyQueue: () => {
                if (!spotify.tracks.length) throw new Error('先同步歌单');
                spotify.tracks.forEach(t => enqueue(t, false));
                mode = 'QUEUE'; page = 'LIST';
                say('已加入队列 ' + spotify.tracks.length + ' 首');
            },
            now: () => currentIdx >= 0 && queue[currentIdx] ?
                { title: queue[currentIdx].title, artist: queue[currentIdx].artist,
                  fallback: fallback && fallback.spotifyId ?
                      { title: fallback.title,
                        url: 'https://open.spotify.com/track/' + fallback.spotifyId } : null } : null,
        }, log);
        companion.start();

        /* ---------- buttons ---------- */
        function updateButtons() {
            ui.text('BTN_PREV', '上一曲');
            ui.text('BTN_PLAY', player.playing ? '暂停' : '播放');
            ui.text('BTN_NEXT', '下一曲');
            ui.text('BTN_PAGE', page === 'PHONE' ? '返回列表' : '扫码搜歌');
            ui.text('BTN_MODE', mode === 'RESULTS' ? '队列' : mode === 'QUEUE' ? '已缓存' : mode === 'CACHE' ? 'Spotify歌单' : '搜索结果');
        }
        ui.onClick('BTN_PREV', () => control('prev'));
        ui.onClick('BTN_PLAY', () => togglePlay());
        ui.onClick('BTN_NEXT', () => control('next'));
        ui.onClick('BTN_PAGE', () => { page = page === 'PHONE' ? 'LIST' : 'PHONE'; updateButtons(); });
        ui.onClick('BTN_MODE', () => {
            mode = mode === 'RESULTS' ? 'QUEUE' : mode === 'QUEUE' ? 'CACHE' : mode === 'CACHE' ? 'SPOTIFY' : 'RESULTS';
            listPage = 0; page = 'LIST'; updateButtons();
        });
        updateButtons();
        process.once('exit', () => { companion.stop(); player.stop(true); });

        /* ---------- drawing ---------- */
        const drawn = {};
        function pixelList(key, paint) {
            if (drawn.key === key) return;
            const surface = font.surface(LIST_W, LIST_H, '#101216');
            paint(surface);
            setImage(IMG_LIST, LIST_W, LIST_H, surface.d);
            drawn.key = key;
        }
        function fitText(text, size, width) {
            let s = font.supported(String(text || '')).text;
            while (s.length > 1 && font.measure('regular', s, size) > width) s = s.slice(0, -1);
            return s;
        }
        function listItems() {
            if (mode === 'QUEUE') return queue.map((q, i) => ({ item: q, queueIdx: i,
                right: i === currentIdx ? (player.playing ? '播放中' : '已暂停') : (cacheFind(q) ? '已缓存' : '') }));
            if (mode === 'CACHE') return cacheIndex.slice().reverse().map(e => ({
                item: { title: e.title, artist: e.artist, duration: e.duration, source: e.source },
                right: e.bits + 'bit ' + mb(e.bytes || 0) }));
            if (mode === 'SPOTIFY') return spotify.tracks.map(t => ({ item: t,
                right: cacheFind(t) ? '已缓存' : 'Spotify' }));
            return results.map(r => ({ item: r, right: cacheFind(r) ? '已缓存' : r.source }));
        }
        function renderList(cv, t) {
            const items = listItems();
            const pages = Math.max(1, Math.ceil(items.length / ROWS));
            if (listPage >= pages) listPage = pages - 1;
            const shown = items.slice(listPage * ROWS, listPage * ROWS + ROWS);
            const head = mode === 'RESULTS' ? '搜索结果' : mode === 'QUEUE' ? '播放队列' : mode === 'CACHE' ? '已缓存' : ('Spotify · ' + (spotify.name || '歌单'));
            pixelList([mode, listPage, items.length, currentIdx, player.playing,
                shown.map(s => s.item.title + s.right).join('|')].join('#'), s => {
                shown.forEach((row, i) => {
                    const y = i * ROW_H;
                    const isCurrent = mode === 'QUEUE' && row.queueIdx === currentIdx;
                    if (isCurrent) {
                        for (let py = y; py < y + ROW_H - 4; py++)
                            for (let px = 0; px < LIST_W; px++) {
                                const o = (py * LIST_W + px) * 4;
                                s.d[o] = 24; s.d[o + 1] = 58; s.d[o + 2] = 38; s.d[o + 3] = 255;
                            }
                    }
                    font.draw(s, 'regular', fitText(row.item.title, 26, 900), 16, y + 36, 26, '#f2f4f6');
                    font.draw(s, 'regular', fitText(row.item.artist, 20, 420), 940, y + 34, 20, '#9aa3ad');
                    font.draw(s, 'regular', clock(row.item.duration) + '  ' + row.right,
                        LIST_W - 16, y + 34, 20, '#9aa3ad', { align: 'right' });
                });
                if (!shown.length)
                    font.draw(s, 'regular', mode === 'RESULTS' ? '扫码用手机搜歌，或点下面常用词' :
                        mode === 'QUEUE' ? '队列是空的' : mode === 'CACHE' ? '还没有缓存' : '扫码同步 Spotify 歌单', 16, 60, 24, '#9aa3ad');
            });
            cv.text(head + (pages > 1 ? '  ' + (listPage + 1) + '/' + pages : ''), 48, 96, 24, t.text, { literal: true });
            cv.image(IMG_LIST, 48, 110, LIST_W, LIST_H);
            shown.forEach((row, i) => {
                cv.target(48, 110 + i * ROW_H, LIST_W, ROW_H - 4, () => {
                    if (mode === 'QUEUE') playAt(row.queueIdx);
                    else enqueue(row.item, true);
                }, 'ROW_' + i, 8);
            });
            if (pages > 1) {
                cv.target(48, 448, 180, 44, () => { listPage = Math.max(0, listPage - 1); }, 'PG_PREV', 8);
                cv.text('上一页', 70, 477, 20, t.dim, { literal: true });
                cv.target(250, 448, 180, 44, () => { listPage = Math.min(pages - 1, listPage + 1); }, 'PG_NEXT', 8);
                cv.text('下一页', 272, 477, 20, t.dim, { literal: true });
            }
            // preset search chips
            PRESETS.forEach((word, i) => {
                const x = 470 + i * 132;
                cv.roundRect(x, 448, 122, 44, 22, '#1c2026');
                cv.text(word, x + 61, 477, 19, t.text, { align: 'center', literal: true });
                cv.target(x, 448, 122, 44, () => search(word).catch(() => {}), 'CHIP_' + i, 22);
            });
        }
        function renderPhone(cv, t) {
            cv.text('手机扫码搜歌', 48, 96, 26, t.text, { literal: true });
            const link = companion.link();
            if (!link) {
                cv.text('还没连上手机热点，车机没有局域网地址。', 48, 160, 22, t.warn, { literal: true });
                cv.text('在应用商店设置里连手机热点后回来。', 48, 200, 20, t.dim, { literal: true });
                return;
            }
            let code = null;
            try { code = qrcode(0, 'M'); code.addData(link); code.make(); } catch (_) {}
            if (code) {
                const n = code.getModuleCount(), size = 300, cell = Math.floor(size / (n + 6));
                const ox = 120, oy = 130;
                cv.roundRect(ox - 16, oy - 16, cell * (n + 6) + 32, cell * (n + 6) + 32, 16, '#ffffff');
                for (let r = 0; r < n; r++) for (let c = 0; c < n; c++)
                    if (code.isDark(r, c)) cv.fillRect(ox + (c + 3) * cell, oy + (r + 3) * cell, cell, cell, '#05070a');
            }
            cv.text('手机连同一个热点，扫码打开页面搜歌，点结果就在车里播。', 560, 200, 22, t.text, { literal: true });
            cv.text(link, 560, 250, 18, t.dim, { literal: true });
            if (companion.error) cv.text(companion.error, 560, 300, 20, t.warn, { literal: true });
        }
        ctx.loop('MAIN', 4, async () => {
            const t = ctx.theme();
            const cv = ctx.canvas(W, H).clear(t.bg);
            try {
                const now = currentIdx >= 0 ? queue[currentIdx] : null;
                const badge = busy || (download ? '下载 ' + download.source + ' ' +
                    (download.total ? Math.floor(download.got * 100 / download.total) + '%' : mb(download.got)) :
                    now ? (player.playing ? '播放中' : '已暂停') + ' ' + clock(player.positionSec()) +
                        ' / ' + clock(now.duration) : uplink.status());
                G.frame(cv, t, ['无损音乐'], 0, [{ text: badge }]);
                if (page === 'PHONE') renderPhone(cv, t);
                else renderList(cv, t);
                if (now && page !== 'PHONE')
                    cv.text('正在播放：' + now.title + ' · ' + now.artist, 48, 508, 19, t.dim, { literal: true });
                else if (notice && Date.now() < noticeUntil)
                    cv.text(notice.slice(0, 90), 48, 508, 19, t.warn, { literal: true });
            } catch (e) {
                cv.clear(t.bg);
                cv.text('无损音乐 / 显示错误', 48, 100, 30, t.warn, { literal: true });
                cv.text(String(e && e.message || e).slice(0, 100), 48, 150, 21, t.text, { literal: true });
            }
            await ui.image('MAIN_GFX', cv);
        });
    }
});
