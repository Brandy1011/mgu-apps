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
const { Sources, matchKey, fits, createController,
    verifyFlacFile, verifyLossyFile } = require('./sources');
const { saveIndexAtomic, evictToCap, loadCacheIndex } = require('./cache');
const { bufferedSeconds, makeSnapshot, fallbackNeeded, MAX_REOPEN_FAILS,
    reopenBackoffMs, reopenSeekPos, streamStatusText,
    downloadStatusText } = require('./progressive');
const { fetchPlaylist } = require('./spotify');
const { Player } = require('./player');
const { Companion } = require('./companion');
const coverLib = require('./cover');
const decodeJpeg = require('./jpeg');

const W = 1600, H = 520;
const IMG_LEFT = 23421, IMG_RIGHT = 23422; // frame uploaded in two halves:
// a single 1600px pixmap can exceed the renderer's texture limit and show blank
// Spotify-style layout: black sidebar, playlist in the middle, big cover
// panel on the right, player bar along the bottom. Spotify green accent.
const GREEN = '#1db954', BG = '#121212', PANEL = '#181818', CARD = '#232323';
const TEXT = '#ffffff', DIM = '#b3b3b3', FAINT = '#727272';
const SIDE_W = 208, BAR_Y = 444;
const LIST_X = 232, LIST_Y = 128, LIST_W = 924, ROW_H = 54, ROWS = 5;
const LIST_H = ROW_H * ROWS;
const COVER_PALETTES = [['#1db954', '#0d5c2e'], ['#7358ff', '#2d1b69'], ['#e8115b', '#5c0a26'],
    ['#148a08', '#0a3d04'], ['#ba5d07', '#4d2603'], ['#0d73ec', '#062f63'],
    ['#e61e32', '#5c0a12'], ['#27856a', '#0f3d30']];
const CACHE_CAP = 768 * 1024 * 1024;
// Progressive (buffer-then-play) playback is OFF by user decision
// 2026-12-23: on the car the ~6 s prefix segment ended in a buffering
// gap before the reopen caught up, so uncached songs download whole
// (parallel Range chunks), verify, cache, then play. The prefix /
// snapshot / reopen code stays behind this switch for a later retry.
const PROGRESSIVE_PLAYBACK = false;
// Prefetch is OFF by user decision 2026-12-24 (播到哪下到哪): no
// background download of the next queue track. It competed for the
// hotspot/disk/CPU while the current song played (stutter) and spent
// ~30MB on songs a skip then wasted. Code stays behind this switch.
const PREFETCH_NEXT = false;
const PRESETS = ['浅影阿', '古风', '红昭愿', '牵丝戏', '赤伶', '周杰伦', '林俊杰', '邓紫棋'];

const clock = s => { s = Math.max(0, Math.round(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const mb = n => (n / 1048576).toFixed(0) + 'MB';

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        // One line so a car log settles the head-unit Node version
        // (8.9 vs 8.16 decides which syntax is safe) for good.
        log.info('[lossless] node ' + process.version);
        const cacheDir = path.join(ctx.dataDir, 'cache');
        try { fs.mkdirSync(ctx.dataDir); } catch (_) {}
        try { fs.mkdirSync(cacheDir); } catch (_) {} // no {recursive} on car Node 8
        // Prefix snapshots from a previous run are dead weight (~1MiB
        // each, never indexed, never evicted): sweep them at startup.
        try {
            fs.readdirSync(cacheDir).forEach(f => {
                if (f.indexOf('.stream-') === 0)
                    try { fs.unlinkSync(path.join(cacheDir, f)); } catch (_) {}
            });
        } catch (_) {}
        const uplink = new Uplink(ctx.dataDir, log);
        const sources = new Sources(uplink, ctx.dataDir, log);
        const player = new Player(ctx.signals, log);

        let page = 'LIST';            // LIST | PHONE
        let mode = 'RESULTS';         // RESULTS | QUEUE | CACHE | SPOTIFY
        let results = [], queue = [], currentIdx = -1;
        let notice = '', noticeUntil = 0, busy = '';
        let download = null;          // { title, source, got, total }
        let activeStream = null;      // progressive download/playback session
        let prefetchController = null;
        let sharedFloorMs = 0;        // nowplaying progress never goes backwards
        let fallback = null;          // Spotify track with no lossless: phone deep-link
        let nowKind = 'flac';         // what is actually playing: flac | lossy
        let lastError = '';           // stays on screen until a play succeeds
        let listPage = 0;
        const say = text => { notice = text; noticeUntil = Date.now() + 8000; };

        /* ---------- cache index ---------- */
        const indexFile = path.join(cacheDir, 'index.json');
        // Atomic writes + startup reconciliation (orphan sweep, cap
        // re-applied): a power cut used to corrupt index.json and turn
        // every cached song into an unevictable orphan.
        let cacheIndex = loadCacheIndex(cacheDir, CACHE_CAP, log).index;
        const saveIndex = () => {
            try { saveIndexAtomic(indexFile, cacheIndex); } catch (_) {}
        };
        const cacheKey = item => matchKey(item.title) + '|' + matchKey(item.artist);
        const validatedCache = {}; // file|size|mtime -> true
        const cachedBadge = {}; // list badge memo, see cachedBadgeFor
        function cacheFind(item, kind) {
            const hit = cacheIndex.find(e => e.key === cacheKey(item) &&
                (e.kind || 'flac') === (kind || 'flac'));
            if (!hit) return null;
            const file = path.join(cacheDir, hit.file);
            let st;
            try { st = fs.statSync(file); } catch (_) { st = null; }
            if (!st || !st.isFile() || st.size <= 0) {
                cacheIndex = cacheIndex.filter(e => e !== hit);
                saveIndex();
                return null;
            }
            // Existence is not integrity: a truncated/corrupt cached
            // file used to be retried forever. Verify head + tail frame
            // once per file version; a bad entry is invalidated and
            // deleted so the song re-downloads / falls back instead.
            const stamp = hit.file + '|' + st.size + '|' + Math.round(st.mtimeMs || 0);
            if (!validatedCache[stamp]) {
                const dur = hit.duration || item.duration || 0;
                const okFile = (hit.kind || 'flac') === 'lossy' ?
                    verifyLossyFile(file, dur) : verifyFlacFile(file, dur);
                if (!okFile) {
                    log.warn('[lossless] bad cache invalidated: ' + hit.title);
                    cacheIndex = cacheIndex.filter(e => e !== hit);
                    try { fs.unlinkSync(file); } catch (_) {}
                    saveIndex();
                    return null;
                }
                validatedCache[stamp] = true;
                hit.bytes = st.size;
            }
            return hit;
        }
        // Best cached copy of a song, FLAC before lossy. A cached song must
        // play straight from disk: no search, no re-download, ever.
        function cacheFindAny(item) {
            return cacheFind(item, 'flac') || cacheFind(item, 'lossy');
        }
        function cacheAdd(item, file, info) {
            delete cachedBadge[cacheKey(item)];
            const kind = info.kind || 'flac';
            // One entry per song: a FLAC supersedes the lossy copy (the
            // cache list showed the same song twice), and a lossy copy is
            // never stored next to a FLAC we already have.
            if (kind === 'lossy' && cacheFind(item, 'flac'))
                return { key: cacheKey(item), kind, title: item.title, artist: item.artist,
                    duration: item.duration, file: path.basename(file), bytes: info.bytes,
                    source: info.source, bits: info.bits, rate: info.rate };
            cacheIndex.filter(e => e.key === cacheKey(item) &&
                (e.kind || 'flac') !== kind).forEach(e => {
                try { fs.unlinkSync(path.join(cacheDir, e.file)); } catch (_) {}
            });
            cacheIndex = cacheIndex.filter(e => e.key !== cacheKey(item));
            const entry = { key: cacheKey(item), kind, title: item.title, artist: item.artist,
                album: item.album || '', cover: item.cover || '',
                duration: item.duration, file: path.basename(file), bytes: info.bytes,
                source: info.source, bits: info.bits, rate: info.rate, at: Date.now() };
            cacheIndex.push(entry);
            // Evict oldest beyond the cap, skipping (not stopping at)
            // the playing track, so the cap cannot stay exceeded.
            evictToCap(cacheIndex, cacheDir, CACHE_CAP,
                queue[currentIdx] ? cacheKey(queue[currentIdx]) : null);
            saveIndex();
            return entry;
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
        let searchToken = 0;
        async function search(keyword) {
            const token = ++searchToken;
            busy = '正在搜索「' + keyword + '」…';
            try {
                const found = await sources.search(keyword);
                // A slower earlier search must not overwrite a newer
                // one's results: the phone list indexes into `results`,
                // so a stale overwrite makes taps play the wrong song.
                if (token !== searchToken) throw new Error('已被新搜索取代');
                results = found;
                mode = 'RESULTS'; listPage = 0; page = 'LIST';
                say(results.length ? '找到 ' + results.length + ' 首，点一首播放' : '没有找到无损');
                return results;
            } catch (e) {
                if (token === searchToken) say('搜索失败：' + (e.message || e));
                throw e;
            } finally { if (token === searchToken) busy = ''; }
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

        /* ---------- progressive (buffer-then-play) session ----------
         * Uncached song: sequential prefix -> snapshot -> BMW player,
         * download continues behind it, completed file is reopened with
         * a seek to the current position before the snapshot runs out.
         * Prefix start failure falls back to whole-file play (old path). */
        async function startPrefix(stream, ready) {
            const cand = stream.cand;
            stream.readyInfo = ready;
            if (stream.userPaused) {
                // Paused before the prefix could start: keep downloading,
                // do not sound. Resume re-enters here with readyInfo.
                stream.mode = ready.mode;
                stream.total = ready.total || stream.total;
                busy = '已暂停：' + cand.title;
                updateButtons();
                return;
            }
            try {
                if (stream.token !== playToken || stream.controller.cancelled) return;
                stream.mode = ready.mode;
                stream.total = ready.total || stream.total;
                stream.contiguousBytes = Math.max(stream.contiguousBytes, ready.contiguous || ready.bytes);
                const duration = cand.duration || (ready.info && ready.info.seconds) || 0;
                stream.segmentEndSec = bufferedSeconds(ready.bytes, stream.total, duration, stream.kind);
                stream.snapshotBytes = ready.bytes;
                const snap = path.join(cacheDir, '.stream-' +
                    crypto.createHash('md5').update(cacheKey(cand) + '|' + stream.kind + '|' + ready.bytes).digest('hex') +
                    (stream.kind === 'lossy' ? '.mp3' : '.flac'));
                stream.snapshotFile = snap;
                // Wait for the prefix to actually reach disk (sequential
                // mode reports network bytes ahead of the file flush).
                for (let i = 0; i < 30; i++) {
                    let size = 0;
                    try { size = fs.statSync(ready.partFile).size; } catch (_) {}
                    if (size >= ready.bytes) break;
                    if (stream.token !== playToken || stream.controller.cancelled) return;
                    await new Promise(r => setTimeout(r, 100));
                }
                await makeSnapshot(ready.partFile, snap, ready.bytes, stream.kind);
                if (stream.token !== playToken || stream.controller.cancelled) {
                    try { fs.unlinkSync(snap); } catch (_) {}
                    return;
                }
                if (stream.userPaused) {
                    // Paused while the snapshot was being made: sounding
                    // now, even briefly, overrides the user's pause.
                    // Resume re-enters with the saved readyInfo.
                    try { fs.unlinkSync(snap); } catch (_) {}
                    busy = '已暂停：' + cand.title;
                    updateButtons();
                    return;
                }
                busy = '正在播放：' + cand.title;
                nowKind = stream.kind; // badge matches the snapshot actually playing
                stream.prefixStarting = true;
                try {
                    await player.play(snap, duration, {
                        segmentEndSec: stream.segmentEndSec,
                        onSegmentEnded: () => segmentEnded(stream),
                        fastFail: true,
                    });
                } finally { stream.prefixStarting = false; }
                if (stream.token !== playToken) {
                    try { fs.unlinkSync(snap); } catch (_) {}
                    return;
                }
                stream.playing = true;
                stream.buffering = false;
                if (stream.userPaused) {
                    stream.pausedPosSec = player.positionSec();
                    await player.pause();
                    busy = '已暂停：' + cand.title;
                } else busy = '';
                say('边下边播 ' + (ready.source || stream.source || '') +
                    (stream.kind === 'lossy' ? ' 有损' : ' FLAC'));
                // Player staged its own copy/hardlink; snapshot path can go.
                try { fs.unlinkSync(snap); } catch (_) {}
                updateButtons();
            } catch (e) {
                if (stream.snapshotFile)
                    try { fs.unlinkSync(stream.snapshotFile); } catch (_) {}
                stream.prefixFailed = true;
                log.warn('[lossless] prefix start: ' + (e.message || e));
                if (stream.token === playToken && !stream.complete)
                    // Never silent: say why it fell back to whole-file.
                    busy = (/没出声|拒绝|报错/.test(String(e.message || e)) ?
                        '快照被拒，整首下载中：' : '边下边播失败，整首下载中：') + cand.title;
            }
        }
        function segmentEnded(stream) {
            if (stream.token !== playToken || stream.reopened) return;
            stream.buffering = true;
            // VBR: the real audio can end seconds before the byte
            // estimate. Adopt the actual position as the segment end
            // so the monitor reopens/buffers now instead of waiting
            // out the estimate in silence.
            const pos = player.positionSec();
            if (pos > 0 && pos < stream.segmentEndSec)
                stream.segmentEndSec = pos;
            busy = '缓冲中：' + stream.cand.title;
            say('缓冲中…');
            updateButtons();
        }
        async function reopenStream(stream, file, segmentEndSec, complete) {
            if (stream.reopening || stream.token !== playToken ||
                stream.userPaused) return;
            stream.reopening = true;
            stream.lastReopenAt = Date.now();
            try {
                // Prefer the BMW player's own clock; wall position is
                // only the fallback (buffering can reset the clock).
                const duration = stream.cand.duration ||
                    (stream.hit && stream.hit.duration) || 0;
                const elapsed = await player.playerTime().catch(() => null);
                const pos = reopenSeekPos(
                    elapsed !== null && elapsed > 1000 ? elapsed / 1000 : null,
                    (stream.userPaused || stream.reopenGivenUp) &&
                        stream.pausedPosSec > 0 ? stream.pausedPosSec :
                        player.positionSec(),
                    stream.segmentEndSec, duration);
                stream.resumePosSec = pos;
                await player.play(file, duration, {
                    seekSec: pos,
                    segmentEndSec: complete ? 0 : segmentEndSec,
                    onSegmentEnded: complete ? null : () => segmentEnded(stream),
                    fastFail: !complete,
                });
                if (stream.token !== playToken) return;
                stream.buffering = false;
                stream.reopenFails = 0;
                stream.nextReopenAt = 0;
                stream.reopenGivenUp = false;
                stream.pausedPosSec = 0;
                busy = '';
                if (complete) {
                    stream.reopened = true;
                    stream.playing = false;
                    if (activeStream === stream) activeStream = null;
                    download = null;
                    say('已下载 ' + (stream.info ? stream.info.source : '') +
                        (stream.kind === 'lossy' ? ' 有损' : ' FLAC 无损'));
                    prefetchNext();
                } else {
                    stream.segmentEndSec = segmentEndSec;
                }
                if (stream.pauseWanted || stream.userPaused) {
                    // Paused during the reopen round-trip: do not leave
                    // it sounding over the user's pause.
                    stream.pauseWanted = false;
                    stream.pausedPosSec = player.positionSec();
                    await player.pause();
                    busy = '已暂停：' + stream.cand.title;
                }
                updateButtons();
            } catch (e) {
                log.warn('[lossless] reopen: ' + (e.message || e));
                if (stream.token === playToken) {
                    // Bounded retries with backoff: reopening every ~2 s
                    // forever makes the song jump on the same phrase.
                    stream.reopenFails = (stream.reopenFails || 0) + 1;
                    stream.nextReopenAt = Date.now() +
                        reopenBackoffMs(stream.reopenFails);
                    if (stream.reopenFails >= MAX_REOPEN_FAILS) {
                        stream.reopenGivenUp = true;
                        stream.userPaused = true;
                        busy = '续播失败，点播放重试：' + stream.cand.title;
                        say('续播失败，点播放重试');
                    } else if (complete && stream.buffering) {
                        busy = '缓冲中：' + stream.cand.title;
                    }
                }
            } finally {
                stream.reopening = false;
            }
        }
        async function maybeBufferReopen(stream) {
            // Only a sequential download has a usable longer prefix;
            // parallel remainder bytes have holes and cannot snapshot.
            if (stream.mode !== 'sequential' || stream.reopening ||
                stream.userPaused) return;
            const duration = stream.cand.duration || 0;
            const haveSec = bufferedSeconds(stream.contiguousBytes, stream.total, duration, stream.kind);
            // Once actually buffering (early VBR EOF), a shorter lead
            // is enough: waiting for the full estimate is silence.
            const needBytes = stream.buffering ? 256 * 1024 : 512 * 1024;
            const needSec = stream.buffering ? 4 : 6;
            if (stream.contiguousBytes < stream.snapshotBytes + needBytes ||
                haveSec < stream.segmentEndSec + needSec) {
                if (!stream.buffering) segmentEnded(stream);
                return;
            }
            const bytes = stream.contiguousBytes;
            const snap = path.join(cacheDir, '.stream-' +
                crypto.createHash('md5').update(cacheKey(stream.cand) + '|' + stream.kind + '|' + bytes).digest('hex') +
                (stream.kind === 'lossy' ? '.mp3' : '.flac'));
            try {
                await makeSnapshot(stream.file + '.part', snap, bytes, stream.kind);
            } catch (e) {
                log.warn('[lossless] buffer snapshot: ' + (e.message || e));
                return;
            }
            if (stream.token !== playToken || player.paused ||
                stream.userPaused) {
                try { fs.unlinkSync(snap); } catch (_) {}
                return;
            }
            stream.snapshotBytes = bytes;
            await reopenStream(stream, snap, haveSec, false);
            try { fs.unlinkSync(snap); } catch (_) {}
        }
        setInterval(() => {
            const stream = activeStream;
            if (!stream || stream.token !== playToken || !stream.playing ||
                stream.reopening || player.paused || stream.pauseWanted ||
                stream.userPaused || stream.reopenGivenUp) return;
            if (Date.now() < (stream.nextReopenAt || 0)) return;
            if (Date.now() - (stream.lastReopenAt || 0) < 2000) return;
            const pos = player.positionSec();
            if (stream.completeReady && stream.hit &&
                (stream.buffering || pos >= stream.segmentEndSec - 4)) {
                reopenStream(stream, path.join(cacheDir, stream.hit.file), 0, true);
            } else if (!stream.complete && pos >= stream.segmentEndSec - 1) {
                maybeBufferReopen(stream);
            }
        }, 500);
        async function playAt(idx) {
            if (idx < 0 || idx >= queue.length) return;
            const token = ++playToken;
            let pauseIntent = false; // user pause during download, across kinds
            if (activeStream) {
                activeStream.controller.cancel();
                if (activeStream.snapshotFile)
                    try { fs.unlinkSync(activeStream.snapshotFile); } catch (_) {}
                activeStream = null;
            }
            sharedFloorMs = 0;
            currentIdx = idx;
            let item = queue[idx];
            // Skip cancels a background prefetch of some other song
            // (hotspot data); tapping the prefetched song itself keeps
            // its download and joins it in sources.download.
            if (prefetchController && prefetchController.dest) {
                const tappedBase = path.join(cacheDir,
                    crypto.createHash('md5').update(cacheKey(item)).digest('hex'));
                if (prefetchController.dest !== tappedBase + '.flac' &&
                    prefetchController.dest !== tappedBase + '.mp3')
                    prefetchController.cancel();
            }
            lastError = '';
            // Download (or reuse cache) and play one kind; throws on failure.
            // cachedOnly: the song is already on disk - playing it must not
            // search or download anything (a player hiccup used to fall
            // through to searching + downloading a lossy copy of a cached
            // FLAC, which is exactly the wait the user complained about).
            async function tryKind(kind, cand, cachedOnly) {
                let hit = cacheFind(cand, kind);
                const wasCached = !!hit;
                if (!hit && cachedOnly) throw new Error('缓存文件没了');
                if (!hit) {
                    busy = (kind === 'lossy' ? '正在下载有损：' : '正在下载无损：') + cand.title;
                    const file = path.join(cacheDir,
                        crypto.createHash('md5').update(cacheKey(cand)).digest('hex') +
                        (kind === 'lossy' ? '.mp3' : '.flac'));
                    // Prefetch of another song yields the hotspot; the
                    // same file is preempted inside sources.download.
                    if (prefetchController && prefetchController.dest !== file)
                        prefetchController.cancel();
                    const controller = createController();
                    controller.dest = file;
                    const stream = {
                        token, kind, cand, file, controller,
                        ready: false, playing: false, complete: false,
                        completeReady: false, reopened: false, buffering: false,
                        prefixFailed: false, prefixPromise: null,
                        bufferedBytes: 0, contiguousBytes: 0, total: 0,
                        snapshotBytes: 0, segmentEndSec: 0, mode: '',
                        source: '', info: null, hit: null, reopening: false,
                        pauseWanted: false, lastReopenAt: 0,
                        userPaused: pauseIntent, readyInfo: null, pausedPosSec: 0,
                        resumePosSec: 0, reopenFails: 0, nextReopenAt: 0,
                        thresholdBytes: 0, prefixStarting: false, retrying: false,
                        reopenGivenUp: false,
                    };
                    activeStream = stream;
                    // Cover rides along with the download instead of after it.
                    const coverPromise = loadCover(cand, null).catch(() => null);
                    let info;
                    try {
                        info = await sources.download(cand, file,
                            (source, got, total, contiguous, threshold) => {
                                stream.source = source;
                                if (threshold) stream.thresholdBytes = threshold;
                                stream.bufferedBytes = Math.max(stream.bufferedBytes, got || 0);
                                stream.contiguousBytes = Math.max(stream.contiguousBytes, contiguous || 0);
                                if (total) stream.total = total;
                                download = { title: cand.title, source,
                                    got: stream.bufferedBytes, total: stream.total };
                                // Link fetch done, bytes moving: let the
                                // download percentage take the status line
                                // (never over a user pause).
                                if (!stream.userPaused &&
                                    (busy.indexOf('星海取链中') === 0 ||
                                     busy.indexOf('正在下载') === 0))
                                    busy = '正在下载：' + cand.title;
                            }, kind === 'lossy', {
                                streaming: PROGRESSIVE_PLAYBACK, controller,
                                onReady: PROGRESSIVE_PLAYBACK ? ready => {
                                    stream.ready = true;
                                    stream.prefixPromise = startPrefix(stream, ready);
                                } : null,
                                onXinghai: () => {
                                    // Three sources had no FLAC; Xinghai
                                    // link resolution (<=8s) before the
                                    // lossy fallback. Clear stale buffer
                                    // numbers so the status line shows it.
                                    stream.bufferedBytes = 0;
                                    stream.contiguousBytes = 0;
                                    download = null;
                                    busy = '星海取链中：' + cand.title;
                                },
                                onDownloadRetry: () => {
                                    // Remainder failed behind a sounding
                                    // prefix: retrying, not stopping it.
                                    stream.retrying = true;
                                    stream.bufferedBytes = 0;
                                    if (download) download.got = 0;
                                },
                            });
                    } catch (e) {
                        if (stream.userPaused) pauseIntent = true;
                        if (activeStream === stream) activeStream = null;
                        download = null;
                        // A sounding prefix must not overlap the fallback.
                        if (stream.playing && token === playToken)
                            await player.stop(false).catch(() => {});
                        throw e;
                    }
                    if (token !== playToken) throw new Error('已切歌');
                    stream.complete = true;
                    stream.info = info;
                    // Prefix start may still be proving itself; wait for
                    // its verdict before deciding whole-file vs reopen.
                    if (stream.prefixPromise) await stream.prefixPromise;
                    if (token !== playToken) throw new Error('已切歌');
                    hit = cacheAdd(cand, file, info);
                    stream.hit = hit;
                    // Tag while the prefix plays (different file), so the
                    // reopened complete file carries cover/tags; never let
                    // a slow cover hold the reopen hostage.
                    const cover = await Promise.race([coverPromise,
                        new Promise(r => setTimeout(() => r(null), 1000))]);
                    try { await ensureTagged(cand, hit, cover); }
                    catch (e) { log.warn('[lossless] tag: ' + (e.message || e)); }
                    if (token !== playToken) throw new Error('已切歌');
                    stream.completeReady = true;
                    download = null;
                    if (stream.playing) {
                        // Monitor reopens the complete file near the
                        // segment end (or now, if already buffering).
                        nowKind = kind;
                        item.source = hit.source || cand.source;
                        if (!stream.buffering) busy = '';
                        setTimeout(() => {
                            if (token === playToken)
                                loadCover(cand, hit).catch(() => {});
                        }, 1500);
                        return;
                    }
                    if (stream.userPaused) {
                        // Paused during download: file is cached and
                        // ready, but sounding now would override the
                        // user's pause. Resume reopens it at pausedPosSec.
                        nowKind = kind;
                        item.source = hit.source || cand.source;
                        busy = '已暂停：' + cand.title;
                        return;
                    }
                    if (activeStream === stream) activeStream = null;
                    say('已下载 ' + info.source + (kind === 'lossy' ? ' 有损 ' :
                        ' FLAC ' + info.bits + 'bit/' + (info.rate / 1000) + 'kHz ') + mb(info.bytes));
                } else {
                    // Cached: never rewrite the file (retag streams ~25MB)
                    // while the player is starting on it - that IO race is
                    // a still-clock failure. Tag before play only when the
                    // cover is already on disk; otherwise fetch the cover
                    // after playback starts and retag when idle, so the
                    // next play of this song has cluster cover + tags.
                    const localCover = await loadCover(cand, hit, true, true)
                        .catch(() => null);
                    if (localCover && (!hit.tagged || !hit.meta)) {
                        try { await ensureTagged(cand, hit, localCover); }
                        catch (e) { log.warn('[lossless] tag: ' + (e.message || e)); }
                    } else if (!hit.tagged || !hit.meta) {
                        pendingTag = { cand, hit };
                    }
                }
                if (token !== playToken) throw new Error('已切歌');
                busy = '正在播放：' + cand.title;
                nowKind = kind; // badge must match the file, even on failure
                await player.play(path.join(cacheDir, hit.file), cand.duration || hit.duration);
                // Cover for the app UI (decode is pure-JS CPU) only after
                // playback is proven, never in front of the start.
                setTimeout(() => {
                    if (token === playToken)
                        loadCover(cand, hit).catch(() => {});
                }, 1500);
                nowKind = kind;
                item.source = hit.source || cand.source;
            }
            try {
                // Cache first, before any search/resolve: a song on disk
                // plays immediately and a failure stays a failure - it
                // never turns into a search + lossy re-download.
                const cached = cacheFindAny(item);
                if (cached) {
                    const kind = (cached.kind || 'flac') === 'lossy' ? 'lossy' : 'flac';
                    try { await tryKind(kind, item, true); }
                    catch (e) {
                        if (token !== playToken || (e && e.message === '已切歌')) return;
                        log.warn('[lossless] cached play: ' + (e.message || e));
                        if (kind === 'lossy') {
                            // Only a lossy copy is cached (an older build's
                            // fallback replaced the FLAC with it) and even
                            // that will not start: fetch the true FLAC
                            // instead of retrying the same dead file.
                            let cand = item;
                            if (!item.hash && !item.rid && !item.contentId) {
                                busy = '正在找无损：' + item.title;
                                cand = await resolveSpotify(item).catch(() => null);
                                if (token !== playToken) return;
                                if (cand) item = queue[idx] = cand;
                            }
                            if (cand) await tryKind('flac', cand);
                            else await tryKind(kind, item, true);
                        } else {
                            await tryKind(kind, item, true); // one player retry, still no download
                        }
                    }
                    if (token !== playToken) return;
                    fallback = null; busy = ''; lastError = '';
                    prefetchNext();
                    updateButtons();
                    return;
                }
                let cand = item;
                if (item.spotify && !item.hash && !item.rid && !item.contentId) {
                    busy = '正在找无损：' + item.title;
                    cand = await resolveSpotify(item);
                    if (token !== playToken) return;
                    if (cand) item = queue[idx] = cand;
                }
                let flacError = null, flacOk = false;
                if (cand) {
                    try { await tryKind('flac', cand); flacOk = true; }
                    catch (e) {
                        if (token !== playToken) return;
                        flacError = e;
                        log.warn('[lossless] flac: ' + (e.message || e));
                    }
                }
                if (fallbackNeeded(flacOk, player.playing, player.paused && !pauseIntent)) {
                    // No true FLAC playable (VIP / no link / player silent):
                    // domestic ordinary quality in the car, not silence.
                    try {
                        if (cand && (cand.hash || cand.rid || cand.contentId)) {
                            await tryKind('lossy', cand);
                        } else throw new Error('没有无损');
                    } catch (e1) {
                        if (token !== playToken) return;
                        busy = '正在找有损：' + item.title;
                        const found = await sources.search(item.title + ' ' + item.artist, true);
                        const lc = found.find(c => fits(c, item.title, item.artist, item.duration));
                        if (!lc) throw flacError || e1;
                        await tryKind('lossy', lc);
                    }
                    if (nowKind === 'lossy') say('没有无损，已走国内有损');
                }
                if (token !== playToken) return;
                fallback = null; busy = ''; lastError = '';
                prefetchNext();
            } catch (e) {
                download = null; busy = '';
                if (token === playToken) {
                    lastError = '播放失败：' + (e.message || e);
                    say(lastError);
                    if (item.spotify) fallback = item;
                }
                log.warn('[lossless] play: ' + (e.message || e));
            }
            updateButtons();
        }
        /* ---------- cover/tags for the cluster + shared lyrics state ----------
         * Cluster widget reads tags + embedded picture from the file;
         * cluster lyrics reads /tmp/mgu-nowplaying.json (same contract as
         * car Spotify). Without these the cluster showed a placeholder
         * cover and no lyrics while this app played. */
        let currentCover = null; // { key, img:{width,height,data} }
        // Cover from the local .cover file, else one fetch from the
        // candidate's own URLs (or the URL stored in the cache index).
        // No three-source search here: that search sat in front of every
        // cached play whose candidate carried no cover URL.
        async function loadCover(cand, hit, localOnly, skipDecode) {
            const coverFile = path.join(cacheDir,
                crypto.createHash('md5').update(cacheKey(cand)).digest('hex') + '.cover');
            let cover = null;
            try {
                const buf = fs.readFileSync(coverFile);
                const mime = coverLib.imageKind(buf);
                if (mime) cover = { buf, mime };
            } catch (_) {}
            if (!cover && !localOnly) {
                let src = cand;
                if (!coverLib.coverUrls(src).length && hit && hit.cover)
                    src = { cover: hit.cover, also: cand.also || [] };
                cover = await coverLib.fetchCover(uplink, src, log);
                if (cover) try { fs.writeFileSync(coverFile, cover.buf); } catch (_) {}
            }
            if (cover && !skipDecode && cover.mime === 'image/jpeg' &&
                (!currentCover || currentCover.key !== cacheKey(cand))) {
                try {
                    const img = decodeJpeg(cover.buf, { formatAsRGBA: true });
                    if (img && img.width > 0 && img.width <= 1024 && img.height <= 1024)
                        currentCover = { key: cacheKey(cand), img };
                } catch (e) { log.warn('[lossless] cover decode: ' + (e.message || e)); }
            }
            return cover;
        }
        async function ensureTagged(cand, hit, cover) {
            const file = path.join(cacheDir, hit.file);
            if (cover === undefined) cover = await loadCover(cand, hit);
            if (!hit.meta || (cover && !hit.tagged)) {
                await coverLib.retag(file,
                    { title: cand.title, artist: cand.artist, album: cand.album || hit.album || '' },
                    cover);
                hit.meta = 1;
                if (cover) hit.tagged = 1;
                if (cand.album) hit.album = cand.album;
                try { hit.bytes = fs.statSync(file).size; } catch (_) {}
                if (cacheIndex.indexOf(hit) >= 0) saveIndex();
            }
        }
        const SHARED = '/tmp/mgu-nowplaying.json';
        let sharedWritten = true, sharedKey = ''; // true: clear a stale file once at startup
        function clearShared() {
            // Once per stop, not every second forever: the 1 s tick used
            // to read+parse the file on every idle/download second.
            if (!sharedWritten) return;
            sharedWritten = false; sharedKey = '';
            try {
                const sh = JSON.parse(fs.readFileSync(SHARED, 'utf8'));
                if (sh && sh.source === 'online-lossless') fs.unlinkSync(SHARED);
            } catch (_) {}
        }
        let sharing = false;
        setInterval(async () => {
            if (sharing) return;
            const now = currentIdx >= 0 ? queue[currentIdx] : null;
            if (!now || (!player.playing && !player.paused) ||
                (activeStream && !activeStream.playing)) { clearShared(); return; }
            sharing = true;
            try {
                const elapsed = await player.playerTime();
                let progressMs = elapsed !== null && elapsed >= 0 ?
                    Math.round(elapsed) : Math.round(player.positionSec() * 1000);
                if (activeStream && activeStream.playing && !activeStream.reopened &&
                    activeStream.segmentEndSec > 0)
                    progressMs = Math.min(progressMs,
                        Math.round(activeStream.segmentEndSec * 1000));
                // Segment reopen/seek must not make lyrics jump backwards.
                progressMs = Math.max(progressMs, sharedFloorMs);
                sharedFloorMs = progressMs;
                const key = cacheKey(now) + '|' + Math.floor(progressMs / 1000) +
                    '|' + (player.playing ? 1 : 0);
                if (key === sharedKey) return;
                sharedKey = key;
                fs.writeFileSync(SHARED + '.tmp', JSON.stringify({
                    source: 'online-lossless', id: cacheKey(now),
                    title: now.title || '', artist: now.artist || '',
                    album: now.album || '',
                    durationMs: Math.round((now.duration || 0) * 1000),
                    progressMs, playing: !!player.playing, at: Date.now(),
                }));
                fs.renameSync(SHARED + '.tmp', SHARED);
                sharedWritten = true;
            } catch (_) {} finally { sharing = false; }
        }, 1000);
        let pendingTag = null; // cached song to retag once idle, not at start
        let prefetching = false, prefetchWanted = false;
        // While a song plays, fetch only the next queue entry in the
        // background (Spotify entries resolved too), so skipping ahead
        // starts from cache instead of a fresh ~30MB wait. One track
        // only (user choice 2026-12-23): prefetching two cost ~60MB of
        // hotspot data and was wasted on a skip.
        async function prefetchNext() {
            if (!PREFETCH_NEXT) return; // off: 播到哪下到哪, no background fetch
            if (prefetching) { prefetchWanted = true; return; }
            prefetching = true;
            try {
                for (let ahead = 1; ahead <= 1; ahead++) {
                    // Yield disk/network while a tapped song is starting:
                    // prefetch IO competing with the player start is a
                    // still-clock failure. In-flight downloads cannot be
                    // cancelled, but no new one starts until playback is up.
                    // Bounded wait: a stream stuck buffering/paused must
                    // not hang prefetch forever, and a track change
                    // abandons this round (the wanted flag reruns it).
                    const waitStart = Date.now(), waitIdx = currentIdx;
                    while (busy || activeStream) {
                        if (currentIdx !== waitIdx) return;
                        if (Date.now() - waitStart > 120000) return;
                        await new Promise(r => setTimeout(r, 500));
                    }
                    const idx = currentIdx + ahead;
                    const next = queue[idx];
                    if (!next || cacheFindAny(next)) continue;
                    let cand = next;
                    try {
                        if (next.spotify && !next.hash && !next.rid && !next.contentId) {
                            cand = await resolveSpotify(next);
                            if (!cand) continue;
                            if (queue[idx] === next) queue[idx] = cand;
                        }
                        if (cacheFindAny(cand)) continue;
                        const base = path.join(cacheDir,
                            crypto.createHash('md5').update(cacheKey(cand)).digest('hex'));
                        const controller = createController();
                        prefetchController = controller;
                        try {
                            controller.dest = base + '.flac';
                            const info = await sources.download(cand, base + '.flac', null,
                                false, { background: true, controller });
                            cacheAdd(cand, base + '.flac', info);
                        } catch (e) {
                            if (controller.cancelled || (e && e.code === 'CANCELLED')) throw e;
                            controller.dest = base + '.mp3';
                            const info = await sources.download(cand, base + '.mp3', null,
                                true, { background: true, controller });
                            cacheAdd(cand, base + '.mp3', info);
                        } finally {
                            if (prefetchController === controller) prefetchController = null;
                        }
                        log.info('[lossless] prefetched ' + cand.title);
                    } catch (e) {
                        if (!(e && e.code === 'CANCELLED'))
                            log.warn('[lossless] prefetch: ' + (e.message || e));
                    }
                }
            } finally {
                prefetching = false;
                if (prefetchWanted) {
                    prefetchWanted = false;
                    prefetchNext();
                }
            }
        }
        player.onEnded = err => {
            clearShared();
            sharedFloorMs = 0;
            if (err) say(err.message);
            if (currentIdx + 1 < queue.length) playAt(currentIdx + 1);
            else {
                currentIdx = -1; updateButtons();
                if (pendingTag) {
                    const job = pendingTag; pendingTag = null;
                    ensureTagged(job.cand, job.hit).catch(e =>
                        log.warn('[lossless] tag: ' + (e.message || e)));
                }
            }
        };
        async function togglePlay() {
            const stream = activeStream;
            if (stream && stream.reopenGivenUp) {
                // Manual retry after bounded reopen failures.
                stream.reopenGivenUp = false;
                stream.reopenFails = 0;
                stream.nextReopenAt = 0;
                stream.userPaused = false;
                stream.pausedPosSec = stream.resumePosSec || stream.pausedPosSec;
                if (stream.completeReady && stream.hit)
                    reopenStream(stream, path.join(cacheDir, stream.hit.file), 0, true);
                else if (stream.readyInfo && !stream.playing)
                    stream.prefixPromise = startPrefix(stream, stream.readyInfo);
                updateButtons();
                return;
            }
            if (stream && !stream.playing && (stream.userPaused || !player.paused)) {
                // Downloading, prefix not sounding yet (or paused before
                // it could start): toggle the intent, never restart the
                // track or resume the previous song underneath.
                stream.userPaused = !stream.userPaused;
                if (stream.userPaused) {
                    if (player.playing) await player.pause();
                    busy = '已暂停：' + stream.cand.title;
                } else if (stream.completeReady && stream.hit) {
                    busy = '';
                    reopenStream(stream, path.join(cacheDir, stream.hit.file), 0, true);
                } else if (stream.readyInfo) {
                    busy = '';
                    stream.prefixPromise = startPrefix(stream, stream.readyInfo);
                } else {
                    busy = '正在下载：' + stream.cand.title;
                }
                updateButtons();
                return;
            }
            if (player.playing) {
                if (stream) {
                    stream.userPaused = true;
                    stream.pausedPosSec = player.positionSec();
                    if (stream.reopening) stream.pauseWanted = true;
                }
                await player.pause();
            } else if (player.paused) {
                if (stream) { stream.userPaused = false; stream.pausedPosSec = 0; }
                if (stream && stream.buffering) {
                    // Segment is at EOF: a PLAY button could restart it.
                    // Just clear the pause bookkeeping; the monitor
                    // reopens with a seek once buffered/complete.
                    stream.pauseWanted = false;
                    player.markResumed();
                } else await player.resume();
            }
            else if (queue.length) playAt(currentIdx >= 0 ? currentIdx : 0);
            updateButtons();
        }
        function control(cmd) {
            if (cmd === 'prev') playAt(Math.max(0, currentIdx - 1));
            else if (cmd === 'next') playAt(Math.min(queue.length - 1, currentIdx + 1));
            else if (cmd === 'play') togglePlay();
        }
        // Steering wheel / panel / CarPlay preemption pauses the BMW
        // player behind our back: fold it into the same userPaused
        // intent the app button uses, so the monitor cannot reopen or
        // advance over it, and an external resume restarts a prefix
        // that was held back while paused.
        player.onExternalPause = paused => {
            const stream = activeStream;
            if (stream && stream.token === playToken) {
                if (paused) {
                    stream.userPaused = true;
                    stream.pausedPosSec = player.positionSec();
                    busy = '已暂停：' + stream.cand.title;
                } else {
                    stream.userPaused = false;
                    stream.pausedPosSec = 0;
                    if (busy.indexOf('已暂停') === 0) busy = '';
                    if (!stream.playing && stream.completeReady && stream.hit)
                        reopenStream(stream,
                            path.join(cacheDir, stream.hit.file), 0, true);
                    else if (!stream.playing && stream.readyInfo &&
                        !stream.complete)
                        stream.prefixPromise =
                            startPrefix(stream, stream.readyInfo);
                }
            }
            updateButtons();
        };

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
        try { companion.start(); } catch (e) { log.warn('[lossless] companion: ' + (e.message || e)); }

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
        process.once('exit', () => { clearShared(); companion.stop(); player.stop(true); });

        /* ---------- drawing (Spotify-style, pixel frame) ----------
         * The kit CJK atlas misses many characters (搜索/队列/歌单 render as ?),
         * so the whole frame is rasterised with this app's own GB2312 font
         * into one image; tap targets are recorded over it. Redrawn only
         * when the state key changes (progress ticks once a second). */
        let frameSurface = null, frameKey = '';
        function px(s, x, y, w, h, hex) {
            x = Math.max(0, Math.round(x)); y = Math.max(0, Math.round(y));
            w = Math.min(s.w - x, Math.round(w)); h = Math.min(s.h - y, Math.round(h));
            if (w <= 0 || h <= 0) return;
            const [r, g, b] = hexRgb(hex);
            const row = Buffer.from([r, g, b, 255]);
            for (let py = y; py < y + h; py++)
                s.d.fill(row, (py * s.w + x) * 4, (py * s.w + x + w) * 4);
        }
        function pxRound(s, x, y, w, h, r, hex) {
            for (let py = 0; py < h; py++) {
                const dy = py < r ? r - py : py >= h - r ? py - (h - r - 1) : 0;
                const inset = dy ? Math.round(r - Math.sqrt(Math.max(0, r * r - dy * dy))) : 0;
                px(s, x + inset, y + py, w - inset * 2, 1, hex);
            }
        }
        function pxCircle(s, cx, cy, r, hex) {
            for (let py = -r; py <= r; py++) {
                const dx = Math.floor(Math.sqrt(r * r - py * py));
                px(s, cx - dx, cy + py, dx * 2 + 1, 1, hex);
            }
        }
        function pxTri(s, x1, y1, x2, y2, x3, y3, hex) {
            const minY = Math.min(y1, y2, y3), maxY = Math.max(y1, y2, y3);
            for (let y = minY; y <= maxY; y++) {
                const xs = [];
                for (const [ax, ay, bx, by] of [[x1, y1, x2, y2], [x2, y2, x3, y3], [x3, y3, x1, y1]]) {
                    if ((ay <= y && by > y) || (by <= y && ay > y))
                        xs.push(ax + (y - ay) * (bx - ax) / (by - ay));
                }
                if (xs.length >= 2) px(s, Math.min(...xs), y, Math.max(...xs) - Math.min(...xs) + 1, 1, hex);
            }
        }
        function pxGrad(s, x, y, w, h, hex1, hex2) {
            const c1 = hexRgb(hex1), c2 = hexRgb(hex2);
            for (let py = 0; py < h; py++) {
                const f = py / Math.max(1, h - 1);
                const row = Buffer.from([0, 1, 2].map(i => Math.round(c1[i] + (c2[i] - c1[i]) * f)).concat(255));
                s.d.fill(row, ((y + py) * s.w + x) * 4, ((y + py) * s.w + x + w) * 4);
            }
        }
        function fitText(text, size, width) {
            let s = font.supported(String(text || '')).text;
            while (s.length > 1 && font.measure('regular', s, size) > width) s = s.slice(0, -1);
            return s;
        }
        function paletteFor(text) {
            let h = 0;
            for (const ch of String(text || '')) h = (Math.imul(h, 31) + ch.codePointAt(0)) >>> 0;
            return COVER_PALETTES[h % COVER_PALETTES.length];
        }
        function hexRgb(hex) {
            return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
        }
        // Generated cover: gradient + title's first character (no image
        // decoder on the head unit for real artwork).
        function coverTile(s, x, y, size, title) {
            const [c1, c2] = paletteFor(title);
            pxGrad(s, x, y, size, size, c1, c2);
            const ch = font.supported(String(title || '无')).text.slice(0, 1) || '无';
            font.draw(s, 'regular', ch, x + size / 2, y + size * 0.72, size * 0.52, '#ffffff', { align: 'center' });
        }
        function coverImage(s, x, y, size, title) {
            const now = currentIdx >= 0 ? queue[currentIdx] : null;
            if (!currentCover || !now || currentCover.key !== cacheKey(now) ||
                !title || title !== now.title) return false;
            const img = currentCover.img;
            const side = Math.min(img.width, img.height);
            const ox = Math.floor((img.width - side) / 2), oy = Math.floor((img.height - side) / 2);
            for (let py = 0; py < size; py++) {
                const sy = oy + Math.floor(py * side / size);
                for (let pxX = 0; pxX < size; pxX++) {
                    const sx = ox + Math.floor(pxX * side / size);
                    const si = (sy * img.width + sx) * 4;
                    const di = ((y + py) * s.w + x + pxX) * 4;
                    s.d[di] = img.data[si]; s.d[di + 1] = img.data[si + 1];
                    s.d[di + 2] = img.data[si + 2]; s.d[di + 3] = 255;
                }
            }
            return true;
        }
        // listItems runs on every 4 fps frame tick (key + paint +
        // targets); cacheFindAny per row was a statSync storm, worst
        // with a long Spotify playlist. Memoise the badge lookup for a
        // few seconds; cacheAdd invalidates it.
        function cachedBadgeFor(item) {
            const k = cacheKey(item), hit = cachedBadge[k];
            if (hit && Date.now() - hit.at < 4000) return hit.v;
            const v = !!cacheFindAny(item);
            cachedBadge[k] = { at: Date.now(), v };
            return v;
        }
        function listItems() {
            if (mode === 'QUEUE') return queue.map((q, i) => ({ item: q, queueIdx: i,
                right: i === currentIdx ? (player.playing ? '播放中' : player.paused ? '已暂停' : lastError || '') : (cachedBadgeFor(q) ? '已缓存' : '') }));
            if (mode === 'CACHE') return cacheIndex.slice()
                .sort((a, b) => (b.at || 0) - (a.at || 0))
                .filter((e, i, all) => all.findIndex(x => x.key === e.key) === i)
                .map(e => ({
                item: { title: e.title, artist: e.artist, album: e.album || '', cover: e.cover || '', duration: e.duration, source: e.source },
                right: ((e.kind || 'flac') === 'lossy' ? '有损 ' : e.bits + 'bit ') + mb(e.bytes || 0) }));
            if (mode === 'SPOTIFY') return spotify.tracks.map(t => ({ item: t,
                right: cachedBadgeFor(t) ? '已缓存' : 'Spotify' }));
            return results.map(r => ({ item: r, right: cachedBadgeFor(r) ? '已缓存' : r.source }));
        }
        const MODES = [['RESULTS', '搜索结果'], ['QUEUE', '播放队列'], ['CACHE', '已缓存'], ['SPOTIFY', 'Spotify 歌单']];
        function paintFrame(s, now, badge, status, items) {
            px(s, 0, 0, W, H, BG);
            /* sidebar */
            px(s, 0, 0, SIDE_W, BAR_Y, '#000000');
            pxCircle(s, 40, 44, 17, GREEN);
            font.draw(s, 'regular', '无损音乐', 68, 54, 25, TEXT);
            MODES.forEach(([m, label], i) => {
                const y = 96 + i * 52, active = page === 'LIST' && mode === m;
                if (active) { pxRound(s, 12, y, SIDE_W - 24, 44, 8, CARD); px(s, 12, y + 8, 4, 28, GREEN); }
                font.draw(s, 'regular', label, 36, y + 30, 21, active ? TEXT : DIM);
            });
            const sy = 96 + MODES.length * 52 + 18;
            pxRound(s, 12, sy, SIDE_W - 24, 46, 23, page === 'PHONE' ? GREEN : CARD);
            font.draw(s, 'regular', '扫码搜歌', SIDE_W / 2, sy + 31, 21,
                page === 'PHONE' ? '#000000' : TEXT, { align: 'center' });
            font.draw(s, 'regular', fitText(uplink.status(), 16, SIDE_W - 32), 20, BAR_Y - 18, 16, FAINT);
            if (page === 'PHONE') {
                pxGrad(s, SIDE_W, 0, W - SIDE_W, 128, '#1f3d2b', BG);
                font.draw(s, 'regular', '手机扫码搜歌', LIST_X, 62, 40, TEXT);
                const link = companion.link();
                if (!link) {
                    font.draw(s, 'regular', '还没连上手机热点，车机没有局域网地址。', LIST_X, 180, 22, '#e8b93e');
                    font.draw(s, 'regular', '在应用商店设置里连手机热点后回来。', LIST_X, 222, 20, DIM);
                } else {
                    let code = null;
                    try { code = qrcode(0, 'M'); code.addData(link); code.make(); } catch (_) {}
                    if (code) {
                        const n = code.getModuleCount(), cell = Math.floor(280 / (n + 6));
                        const ox = 280, oy = 140;
                        pxRound(s, ox - 16, oy - 16, cell * (n + 6) + 32, cell * (n + 6) + 32, 16, '#ffffff');
                        for (let r = 0; r < n; r++) for (let c = 0; c < n; c++)
                            if (code.isDark(r, c)) px(s, ox + (c + 3) * cell, oy + (r + 3) * cell, cell, cell, '#05070a');
                    }
                    font.draw(s, 'regular', '手机连同一个热点，扫码打开页面搜歌，点结果就在车里播。', 700, 210, 22, TEXT);
                    font.draw(s, 'regular', '也可以在页面里同步 Spotify 网页版歌单。', 700, 252, 20, DIM);
                    font.draw(s, 'regular', link, 700, 300, 18, DIM);
                    if (companion.error) font.draw(s, 'regular', companion.error, 700, 348, 20, '#e8b93e');
                }
            } else {
                /* playlist header + rows */
                items = items || listItems();
                const pages = Math.max(1, Math.ceil(items.length / ROWS));
                if (listPage >= pages) listPage = pages - 1;
                const shown = items.slice(listPage * ROWS, listPage * ROWS + ROWS);
                const head = mode === 'RESULTS' ? '搜索结果' : mode === 'QUEUE' ? '播放队列' :
                    mode === 'CACHE' ? '已缓存' : (spotify.name || 'Spotify 歌单');
                pxGrad(s, SIDE_W, 0, 1168 - SIDE_W, 128, '#1f3d2b', BG);
                font.draw(s, 'regular', fitText(head, 40, 700), LIST_X, 62, 40, TEXT);
                font.draw(s, 'regular', items.length + ' 首' +
                    (pages > 1 ? '  ·  ' + (listPage + 1) + '/' + pages : '') +
                    (badge ? '  ·  ' + badge : ''), LIST_X, 94, 18, DIM);
                if (pages > 1) {
                    pxRound(s, 1020, 30, 56, 40, 20, CARD);
                    font.draw(s, 'regular', '<', 1048, 59, 26, listPage > 0 ? TEXT : FAINT, { align: 'center' });
                    pxRound(s, 1088, 30, 56, 40, 20, CARD);
                    font.draw(s, 'regular', '>', 1116, 59, 26, listPage < pages - 1 ? TEXT : FAINT, { align: 'center' });
                }
                shown.forEach((row, i) => {
                    const y = LIST_Y + i * ROW_H;
                    const isCurrent = mode === 'QUEUE' && row.queueIdx === currentIdx;
                    if (isCurrent) pxRound(s, LIST_X, y + 2, LIST_W, ROW_H - 4, 8, CARD);
                    font.draw(s, 'regular', String(listPage * ROWS + i + 1), LIST_X + 34, y + 35, 19,
                        isCurrent ? GREEN : FAINT, { align: 'center' });
                    coverTile(s, LIST_X + 56, y + 5, 44, row.item.title);
                    font.draw(s, 'regular', fitText(row.item.title, 23, 560), LIST_X + 118, y + 27, 23,
                        isCurrent ? GREEN : TEXT);
                    font.draw(s, 'regular', fitText(row.item.artist, 18, 560), LIST_X + 118, y + 48, 18, DIM);
                    font.draw(s, 'regular', clock(row.item.duration) + '  ' + row.right,
                        LIST_X + LIST_W - 14, y + 35, 18, isCurrent ? GREEN : DIM, { align: 'right' });
                });
                if (!shown.length)
                    font.draw(s, 'regular', mode === 'RESULTS' ? '扫码用手机搜歌，或点下面常用词' :
                        mode === 'QUEUE' ? '队列是空的' : mode === 'CACHE' ? '还没有缓存' : '扫码同步 Spotify 歌单',
                        LIST_X + 16, LIST_Y + 60, 24, DIM);
                PRESETS.forEach((word, i) => {
                    const x = LIST_X + i * 116;
                    pxRound(s, x, LIST_Y + LIST_H + 8, 108, 36, 18, CARD);
                    font.draw(s, 'regular', word, x + 54, LIST_Y + LIST_H + 32, 18, TEXT, { align: 'center' });
                });
                /* now-playing cover panel */
                px(s, 1168, 0, W - 1168, BAR_Y, PANEL);
                const x = 1188, size = 264;
                if (!coverImage(s, x, 24, size, now ? now.title : ''))
                    coverTile(s, x, 24, size, now ? now.title : '无损音乐');
                font.draw(s, 'regular', fitText(now ? now.title : '无损音乐', 27, size), x, 24 + size + 42, 27, TEXT);
                font.draw(s, 'regular', fitText(now ? now.artist : '搜一首歌，车机里播真无损', 20, size),
                    x, 24 + size + 74, 20, DIM);
                if (now) {
                    pxRound(s, x, 24 + size + 92, 118, 34, 17, fallback ? CARD : GREEN);
                    font.draw(s, 'regular', fallback ? 'Spotify 兜底' : nowKind === 'lossy' ? '有损' : 'FLAC 无损', x + 59,
                        24 + size + 115, 18, fallback ? TEXT : '#000000', { align: 'center' });
                    if (now.source) font.draw(s, 'regular', now.source, x + 132, 24 + size + 115, 18, DIM);
                }
            }
            /* bottom player bar */
            px(s, 0, BAR_Y, W, H - BAR_Y, PANEL);
            px(s, 0, BAR_Y, W, 1, '#282828');
            if (now) {
                if (!coverImage(s, 16, BAR_Y + 12, 52, now.title)) coverTile(s, 16, BAR_Y + 12, 52, now.title);
                font.draw(s, 'regular', fitText(now.title, 20, 300), 82, BAR_Y + 34, 20, TEXT);
                font.draw(s, 'regular', fitText(now.artist, 17, 300), 82, BAR_Y + 58, 17, DIM);
            } else {
                font.draw(s, 'regular', '无损音乐', 20, BAR_Y + 42, 20, DIM);
            }
            const cx = W / 2, cy = BAR_Y + 26;
            pxTri(s, cx - 78, cy - 11, cx - 78, cy + 11, cx - 98, cy, DIM);
            px(s, cx - 104, cy - 11, 5, 22, DIM);
            pxCircle(s, cx, cy, 21, TEXT);
            if (player.playing) {
                px(s, cx - 8, cy - 10, 6, 20, '#000000');
                px(s, cx + 2, cy - 10, 6, 20, '#000000');
            } else {
                pxTri(s, cx - 6, cy - 11, cx - 6, cy + 11, cx + 12, cy, '#000000');
            }
            pxTri(s, cx + 78, cy - 11, cx + 78, cy + 11, cx + 98, cy, DIM);
            px(s, cx + 99, cy - 11, 5, 22, DIM);
            const pos = now ? player.positionSec() : 0;
            const dur = now ? (now.duration || 0) : 0;
            const frac = dur > 0 ? Math.min(1, pos / dur) : 0;
            const pxX = cx - 260, pw = 520, py = BAR_Y + 62;
            font.draw(s, 'regular', clock(pos), pxX - 14, py + 6, 16, DIM, { align: 'right' });
            pxRound(s, pxX, py, pw, 5, 3, '#4d4d4d');
            if (frac > 0) pxRound(s, pxX, py, Math.max(5, pw * frac), 5, 3, GREEN);
            pxCircle(s, Math.round(pxX + pw * frac), py + 2, 7, TEXT);
            font.draw(s, 'regular', clock(dur), pxX + pw + 14, py + 6, 16, DIM);
            if (status)
                font.draw(s, 'regular', fitText(status, 18, 360), W - 20, BAR_Y + 42, 18,
                    download || busy ? GREEN : DIM, { align: 'right' });
        }
        function addTargets(cv, items) {
            MODES.forEach(([m], i) => {
                cv.target(12, 96 + i * 52, SIDE_W - 24, 44, () => {
                    mode = m; listPage = 0; page = 'LIST'; updateButtons();
                }, 'NAV_' + m, 8);
            });
            cv.target(12, 96 + MODES.length * 52 + 18, SIDE_W - 24, 46, () => {
                page = page === 'PHONE' ? 'LIST' : 'PHONE'; updateButtons();
            }, 'NAV_SCAN', 23);
            if (page === 'LIST') {
                items = items || listItems();
                const pages = Math.max(1, Math.ceil(items.length / ROWS));
                const shown = items.slice(listPage * ROWS, listPage * ROWS + ROWS);
                if (pages > 1) {
                    cv.target(1020, 30, 56, 40, () => { listPage = Math.max(0, listPage - 1); }, 'PG_PREV', 20);
                    cv.target(1088, 30, 56, 40, () => { listPage = Math.min(pages - 1, listPage + 1); }, 'PG_NEXT', 20);
                }
                shown.forEach((row, i) => {
                    cv.target(LIST_X, LIST_Y + i * ROW_H, LIST_W, ROW_H - 4, () => {
                        if (mode === 'QUEUE') playAt(row.queueIdx);
                        else enqueue(row.item, true);
                    }, 'ROW_' + i, 8);
                });
                PRESETS.forEach((word, i) => {
                    cv.target(LIST_X + i * 116, LIST_Y + LIST_H + 8, 108, 36,
                        () => search(word).catch(() => {}), 'CHIP_' + i, 18);
                });
            }
            const cx = W / 2, cy = BAR_Y + 26;
            cv.target(cx - 118, cy - 20, 52, 40, () => control('prev'), 'BAR_PREV', 20);
            cv.target(cx - 24, cy - 24, 48, 48, () => control('play'), 'BAR_PLAY', 24);
            cv.target(cx + 66, cy - 20, 52, 40, () => control('next'), 'BAR_NEXT', 20);
        }
        ctx.loop('MAIN', 4, async () => {
            const cv = ctx.canvas(W, H).clear(BG);
            try {
                const now = currentIdx >= 0 ? queue[currentIdx] : null;
                const badge = (PROGRESSIVE_PLAYBACK ?
                    streamStatusText(activeStream, download) :
                    // Whole-file mode: percentage first, but a pause or
                    // Xinghai link fetch (busy) must not be covered.
                    (busy && busy.indexOf('正在下载') !== 0 ? '' :
                        downloadStatusText(download))) ||
                    busy || (download ? '下载 ' + download.source + ' ' +
                    (download.total ? Math.floor(download.got * 100 / download.total) + '%' : mb(download.got)) : '');
                const status = badge || (notice && Date.now() < noticeUntil ? notice :
                    now ? (player.playing ? '播放中' : player.paused ? '已暂停' : lastError) : lastError);
                const items = page === 'LIST' ? listItems() : [];
                const key = [page, mode, listPage, items.length, currentIdx, player.playing,
                    now ? now.title + now.artist : '', fallback ? 'fb' : '', nowKind, lastError,
                    currentCover ? currentCover.key : '',
                    Math.floor(player.positionSec()),
                    // Download % in the key repainted the full 1600x520
                    // frame at every percent; 2% steps halve that while
                    // the status text itself stays exact on repaint.
                    badge.replace(/(\d+)%/, (m, n) => (Math.floor(n / 2) * 2) + '%'),
                    status.replace(/(\d+)%/, (m, n) => (Math.floor(n / 2) * 2) + '%'),
                    uplink.status(),
                    companion.link() || '', companion.error || '',
                    items.slice(listPage * ROWS, listPage * ROWS + ROWS)
                        .map(r => r.item.title + r.right).join('|')].join('#');
                if (key !== frameKey) {
                    if (!frameSurface) frameSurface = font.surface(W, H, BG);
                    paintFrame(frameSurface, now, badge, status, items);
                    const half = W / 2;
                    [IMG_LEFT, IMG_RIGHT].forEach((id, part) => {
                        const tile = Buffer.alloc(half * H * 4);
                        for (let y = 0; y < H; y++)
                            frameSurface.d.copy(tile, y * half * 4,
                                (y * W + part * half) * 4, (y * W + (part + 1) * half) * 4);
                        setImage(id, half, H, tile, false);
                    });
                    frameKey = key;
                }
                cv.image(IMG_LEFT, 0, 0, W / 2, H);
                cv.image(IMG_RIGHT, W / 2, 0, W / 2, H);
                addTargets(cv, items);
            } catch (e) {
                cv.clear(BG);
                cv.text('无损音乐 / 显示错误', 48, 100, 30, '#e8b93e', { literal: true });
                cv.text(String(e && e.message || e).slice(0, 100), 48, 150, 21, TEXT, { literal: true });
            }
            await ui.image('MAIN_GFX', cv);
        });
    }
});
