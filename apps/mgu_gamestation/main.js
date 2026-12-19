'use strict';

/**
 * BMW ID7 GameStation: wiring. Drawing lives in ui.js, the running game in session.js,
 * files in library.js, the phone pads in controller_server.js (firewall: native/game-net).
 * Emulation runs locally in JavaScript or the native helper; phones are input devices only.
 * Emulation requires a recent, valid speed. By default it runs only while parked.
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const kitCanvas = require('./kit/canvas');
const {setImage, imageById} = require('./kit/record');
const {testImage, SIZES} = require('./gpu_test');
const {ControllerServer} = require('./controller_server');
const {Library, title} = require('./library');
const {Session} = require('./session');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {byId, CORE_FILES} = require('./core_registry');
// Consoles whose helper core reads data/bios/<console> (and writes saves): the DS and Retro Cores 0.7.0.
const OWN_DIRS = new Set(['nds'].concat(Object.keys(CORE_FILES)));
const {AudioOutput} = require('./audio');
const {AudioRoute} = require('./audio_route');
const {IDrivePad, padsForMode} = require('./idrive_pad');
const {makeUi, PAGE, PAGE_SIZE, PLATFORMS, IMAGE, W, H} = require('./ui');
const consoleOrder = require('./console_order');
const consoleArt = require('./console_art');
const {consolePixels} = require('./console_pixels');

const NOTICE_MS = {info: 5000, warn: 8000, error: 10000};
const MODE_ORDER = ['phones', 'phone', 'idrive', 'hybrid'];
const SPEED_FRESH_MS = 5000, SPEED_MAX_KMH = 0.5;
const TEST_IMAGE = 72, METRICS_ROWS = 10;
// Direct video (0.9.0): native cores write frames to /dev/shm and mgu-render reads them itself.
const VIDEO_ID = 75, VIDEO_REREGISTER_MS = 2000;
const MSG_VIDEO = 13, MSG_DROP_VIDEO = 14;
// Box art (0.10.0): PNG files the renderer decodes itself (X_PNG), in 40 picture ids reused oldest first.
const X_PNG = 0x4d520007, COVER_FIRST = 120, COVER_SLOTS = 40, COVER_MAX = 256, COVER_UPLOADS_PER_TICK = 2;
// Console pictures on the overview (0.15.0): one fixed picture id per console, after the covers.
const CONSOLE_FIRST = COVER_FIRST + COVER_SLOTS;
const {Covers} = require('./covers');
const {ScreenMirror} = require('./screen_mirror');
const mirrorFrames = require('./mirror_frames');
const MIRROR_EVERY_MS = 66;   // at most 15 pictures a second to the cluster / HUD (the HUD takes 10)
const KEY_NAMES = {a: 'A', b: 'B', c: 'C', x: 'X', y: 'Y', l: 'L', r: 'R', start: 'START', select: 'SELECT'};

mgu.run({
    async start(ctx) {
        let events = [], logPage = 0, metricsPage = 0, gpuTest = null, slot = 1, tone = null, toneResult = null;
        let audioPage = false, displayMode = 'standard', gameMenu = false;
        function record(level, message) {
            ctx.log[level](message);
            if (events.length === 100) events.shift();
            events.push(new Date().toISOString() + ' ' + level.toUpperCase() + ' ' + String(message).slice(0, 200));
        }
        const log = {info: text => record('info', text), warn: text => record('warn', text)};
        log.info('[GameStation] started');
        // The phone server is created further down; the sink asks it lazily.
        let server = null;
        const audio = new AudioOutput(ctx.dataDir, {router: new AudioRoute(ctx.signals),
            phone: {listening: () => !!server && server.soundListening(), send: pcm => !!server && server.sendSound(pcm)},
            onError: message => log.warn('[GameStation] audio: ' + message),
            onState: message => log.info('[GameStation] audio: ' + message)});
        const audioOn = () => ctx.settings.get('audioEnabled') === true && ctx.settings.get('audioOutput') !== 'off';
        const configureAudio = () => audio.configure(audioOn(), ctx.settings.get('audioVolume'), ctx.settings.get('audioOutput'));
        const configuredDisplay = () => {
            const mode = ctx.settings.get('gameDisplayMode');
            return mode === 'immersive' || mode === 'fullscreen' || mode === 'absolute' ? mode : 'standard';
        };
        const ui = makeUi(G, kitCanvas);
        const library = new Library(ctx.dataDir);
        const covers = new Covers(ctx.dataDir, log);
        // key -> {id, info, mtime, used}; info is the renderer connection's READY info (new on reconnect)
        const coverPics = new Map();
        let coverUploads = 0, consoleUploads = 0, coverAskedAt = 0, coverAskedKey = '';
        const idrive = new IDrivePad();
        // Cluster / HUD: the running game as a cluster-render video layer (Settings > Also show game on).
        const mirror = new ScreenMirror({log, app: 'mgu_gamestation',
            onEvent: (level, code, detail) => { if (level !== 'INFO') log.warn('[GameStation] ' + code + ' ' + detail); }});
        const mirrorState = {};
        let mirrorDue = 0, mirrorBuffer = null;

        let page = PAGE.GAMES, platform = 0, deleting = false, armed = null, notice = null;
        let browsing = false, homePage = 0;     // Games: console overview, or one console's games
        let order = consoleOrder.load(ctx.dataDir, PLATFORMS.map(p => p.id)), arranging = false, arrangeSel = null;
        const consolePics = new Map();
        const listPage = {};
        let session = null, running = false, grabbed = false, lastInputgateAt = 0;
        let counts = library.counts(), countsAt = Date.now();
        let fps = 0, fpsFrames = 0, fpsAt = Date.now(), lastBroadcast = 0, pacingLogAt = 0, pacingLogged = '';
        let videoFps = 0, lastSubmitted = 0, lastDeferred = 0, videoBusyUntil = 0, lastGpu = null;
        let outputDue = 0, emulationTimer = null, videoBuffer = null;
        let direct = null, directSeq = 0, pictureRect = null, touch = {x: 0, y: 0, down: false};
        let cpu = process.cpuUsage(), cpuPercent = 0, rendererState = '', lastIssue = '';
        const lastGame = library.last();
        if (lastGame) platform = Math.max(0, PLATFORMS.findIndex(p => p.id === lastGame.kind));

        const configuredMode = () => MODE_ORDER.indexOf(ctx.settings.get('controllerMode')) >= 0 ? ctx.settings.get('controllerMode') : 'phones';
        const mode = () => {
            const selected = configuredMode();
            if (!passengerPlay()) return selected;
            return selected === 'idrive' ? 'phone' : selected === 'hybrid' ? 'phones' : selected;
        };
        const useIDrive = () => mode() === 'idrive' || mode() === 'hybrid';
        function say(text, level) {
            level = level || 'info';
            notice = text ? {text: String(text), level, until: Date.now() + NOTICE_MS[level]} : null;
        }

        /* ---------------- vehicle speed and gameplay permission ---------------- */
        let speed = null, speedAt = 0, checkSafety = () => {};
        ctx.signals.watch('de.bmw.infotainment.vehicle.Vehicle2', '1', {
            statusCarSpeed2: v => {
                const raw = v && v.speedVehicleCentreOfGravity;
                if (Number.isInteger(raw) && raw >= 0 && raw < 65535) {
                    speed = raw * 0.015625;
                    speedAt = Date.now();
                } else speed = null;
                checkSafety();
            },
        }, log, {pollMs: 2000}).then(s => {
            if (s && s.error) log.warn('[GameStation] speed subscription: ' + s.error);
        }).catch(e => log.warn('[GameStation] speed subscription: ' + e.message));
        const fresh = () => {
            const age = Date.now() - speedAt;
            return speed !== null && age >= 0 && age < SPEED_FRESH_MS;
        };
        const parked = () => fresh() && speed <= SPEED_MAX_KMH;
        const lock = () => !fresh() ? 'nosignal' : speed > SPEED_MAX_KMH ? 'moving' : 'parked';
        const passengerPlay = () => lock() === 'moving' && ctx.settings.get('passengerPlayWhileMoving') === true;
        const gameAllowed = () => parked() || passengerPlay();
        const lockHint = () => lock() === 'nosignal' ? 'Waiting for a valid vehicle-speed signal. Games stay paused.' :
            lock() === 'moving' ? 'The car is moving. Games are paused until it stands still.' : '';

        /* ---------------- iDrive controller ---------------- */
        function configureIDrive() {
            idrive.configure({turnClockwise: ctx.settings.get('idriveClockwise'),
                turnCounterclockwise: ctx.settings.get('idriveCounterclockwise')});
        }
        configureIDrive();
        configureAudio();
        ctx.settings.onChange(key => {
            if (key === 'idriveClockwise' || key === 'idriveCounterclockwise' || key === null) configureIDrive();
            if (key === 'audioEnabled' || key === 'audioVolume' || key === 'audioOutput' || key === null) {
                stopTone(); configureAudio();
            }
            if (key === 'passengerPlayWhileMoving') checkSafety();
            if (key === 'gameDisplayMode' || key === null) setDisplayMode(configuredDisplay());
            if (key === 'audioDiagnostics' && ctx.settings.get(key) === true) {
                if (ctx.display && ctx.display.sheet && ctx.display.closeSheet) ctx.display.closeSheet();
                openAudioDiagnostics();
                if (ctx.ui.close && ctx.ui.isVisible('SETTINGS')) ctx.ui.close('SETTINGS');
                ctx.settings.set(key, false);
            }
        });
        if (ctx.controller && ctx.controller.onInput) ctx.controller.onInput(v => {
            lastInputgateAt = Date.now();
            idrive.raw(v);
        });
        // Fallback when inputgate is absent: BMW FrontCCU SOME/IP stream.
        // A recent inputgate event wins so a single click is not counted twice.
        ctx.signals.watch('de.bmw.infotainment.controlelements.FrontCCU', '1', {
            statusRotaryEncoderState: v => { if (Date.now() - lastInputgateAt > 1000) idrive.raw(v); },
        }, log).then(s => {
            if (s && s.error) log.warn('[GameStation] FrontCCU signal: ' + s.error);
        }).catch(e => log.warn('[GameStation] FrontCCU signal: ' + e.message));

        /* ---------------- the running game ---------------- */
        const sheetOpen = () => !!(ctx.display && ctx.display.sheet);
        const inFront = () => ctx.ui.isVisible('MAIN') && ctx.ui.hasFocus('MAIN') && !sheetOpen() &&
            !(gpu() && gpu().native && gpu().front === false);
        const gpu = () => ctx.display && ctx.display.gpu;
        const gpuActive = () => ctx.display && typeof ctx.display.active === 'function' && ctx.display.active('MAIN');
        const videoIssue = () => {
            if (!session || !ctx.display || typeof ctx.display.active !== 'function' ||
                (process.env.MGU_RENDERER || ctx.settings.get('renderer')) === 'software') return null;
            const client = gpu();
            if (!gpuActive()) return {title: 'VIDEO OUTPUT UNAVAILABLE', detail: 'The GPU renderer is not ready for this screen.'};
            if (direct && direct.session === session) {
                if (!client.native || !client.info || !client.info.video)
                    return {title: 'VIDEO OUTPUT UNAVAILABLE', detail: 'This renderer does not offer video frames. Set Direct video to Off.'};
                return direct.error ? {title: 'FRAME OUTPUT FAILED', detail: direct.error} : null;
            }
            const unavailable = client.imageUnavailable();
            if (unavailable) return {title: unavailable, detail: 'Check the renderer version and negotiated pixmap capability.'};
            if (client.imageStats.error) return {title: 'FRAME UPLOAD FAILED', detail: client.imageStats.error};
            return null;
        };
        const mayRun = () => !!session && page === PAGE.PLAY && gameAllowed() && inFront() && !videoIssue() && !gameMenu;
        function releaseImage(id) {
            if (gpu()) gpu().dropImage(id);
            imageById.delete(id);
        }
        // Direct video: the renderer reads the helper's /dev/shm frames and redraws by itself.
        function directAvailable() {
            const client = gpu();
            return ctx.settings.get('directVideo') !== 'off' && (process.env.MGU_RENDERER || ctx.settings.get('renderer')) !== 'software' &&
                !!(client && client.ready && client.native && client.info && client.info.video && gpuActive());
        }
        function videoMessage(type, id, file) {
            const client = gpu();
            if (!client || !client.ready || !client.native || typeof client._write !== 'function') return false;
            const name = file ? Buffer.from(file + '\0', 'utf8') : null;
            const len = name ? (name.length + 3) & ~3 : 0;
            const b = Buffer.alloc(12 + len);
            b.writeUInt32LE(type, 0); b.writeUInt32LE(4 + len, 4); b.writeUInt32LE(id, 8);
            if (name) name.copy(b, 12);
            return !!client._write(b);
        }
        /** {id, w, h} of a game's box art shown by the renderer, or null (the console tag is drawn instead). */
        function coverFor(kind, name) {
            const info = covers.info(kind, name), client = gpu();
            if (!info || !client || !client.ready || !client.native || !client.info || !client.info.png ||
                typeof client._write !== 'function' || !gpuActive()) return null;
            const key = kind + '/' + name, now = Date.now();
            let pic = coverPics.get(key);
            if (pic && pic.info === client.info && pic.mtime === info.mtime) {
                pic.used = now;
                return pic;
            }
            if (coverUploads >= COVER_UPLOADS_PER_TICK) return null;
            let id = pic ? pic.id : 0;
            if (!id) {
                const taken = new Set(Array.from(coverPics.values()).map(p => p.id));
                for (let i = 0; i < COVER_SLOTS && !id; i++) if (!taken.has(COVER_FIRST + i)) id = COVER_FIRST + i;
                if (!id) {          // reuse the picture shown longest ago
                    let oldest = null;
                    coverPics.forEach((p, k) => { if (!oldest || p.used < oldest[1].used) oldest = [k, p]; });
                    id = oldest[1].id;
                    coverPics.delete(oldest[0]);
                }
            }
            let png;
            try { png = fs.readFileSync(info.file); } catch (_) { return null; }
            const pad = (4 - (png.length & 3)) & 3, b = Buffer.alloc(16 + png.length + pad);
            b.writeUInt32LE(X_PNG, 0); b.writeUInt32LE(8 + png.length + pad, 4);
            b.writeUInt32LE(id, 8); b.writeUInt32LE(COVER_MAX, 12);
            png.copy(b, 16);
            if (!client._write(b)) return null;
            coverUploads++;
            const scale = Math.min(1, COVER_MAX / Math.max(info.w, info.h));
            pic = {id, w: Math.max(1, Math.round(info.w * scale)), h: Math.max(1, Math.round(info.h * scale)),
                info: client.info, mtime: info.mtime, used: now};
            coverPics.set(key, pic);
            return pic;
        }
        function consolePicture(kind) {
            const art = consoleArt.art[kind], index = PLATFORMS.findIndex(p => p.id === kind);
            if (!art || index < 0 || (gpuActive() && gpu().imageUnavailable())) return null;
            if (consolePics.has(kind)) return consolePics.get(kind);
            if (consoleUploads >= COVER_UPLOADS_PER_TICK) return null;
            const id = CONSOLE_FIRST + index;
            consoleUploads++;
            try {
                setImage(id, art.w, art.h, consolePixels(art));
                const pic = {id, w: art.w, h: art.h, pixmap: true};
                consolePics.set(kind, pic);
                return pic;
            } catch (e) {
                log.warn('[GameStation] console picture ' + kind + ': ' + e.message);
                consolePics.set(kind, null);
                return null;
            }
        }
        /** Ask for box art of the games on screen (car online; the phone can also send them). */
        function askCovers(items) {
            if (ctx.settings.get('coverDownload') === 'off' || !items.length) return;
            const key = items.map(i => i.kind + '/' + i.name).join('|'), now = Date.now();
            if (key === coverAskedKey && now - coverAskedAt < 60000) return;
            coverAskedKey = key; coverAskedAt = now;
            covers.request(items);
        }
        function registerDirect(force) {
            if (!direct || !direct.width) return;
            const client = gpu(), now = Date.now();
            if (!force && direct.client === client && now - direct.registeredAt < VIDEO_REREGISTER_MS) return;
            // VIDEO again with the same id replaces it, so a renderer reconnect or PLACE never loses the frames.
            if (videoMessage(MSG_VIDEO, VIDEO_ID, direct.file)) {
                if (direct.client !== client) log.info('[GameStation] direct video ' + direct.width + 'x' + direct.height + ' registered');
                direct.client = client;
                direct.registeredAt = now;
            }
        }
        function dropDirect() {
            if (!direct) return;
            videoMessage(MSG_DROP_VIDEO, VIDEO_ID);
            try { fs.unlinkSync(direct.file); } catch (_) { /* the helper removed it */ }
            direct = null;
        }
        function stopGpuTest() {
            if (!gpuTest) return;
            releaseImage(TEST_IMAGE);
            gpuTest = null;
        }
        function startGpuTest(index, moving) {
            const [w, h] = SIZES[index];
            gpuTest = {index, w, h, moving, phase: 0, due: 0, pixels: Buffer.alloc(w * h * 4),
                registered: false};
            log.info('[GameStation] GPU test ' + w + 'x' + h + (moving ? ' moving' : ' static'));
        }
        function advanceGame() {
            const go = mayRun();
            if (!session) { running = false; return; }
            running = go && !session.paused;
            if (!tone) audio.setActive(running && !!byId[session.kind].audio);
            if (session.game.setAudioEnabled) session.game.setAudioEnabled(audio.acceptsPcm());
            const ran = session.step(padsForMode(mode(), idrive.buttons(), server.pads()), go);
            fpsFrames += ran;
            if (session.paused && running) {
                running = false;
                releasePlay(session.reason === 'user');
                log.warn('[GameStation] ' + session.reason + ': ' + session.detail);
            }
            if (running && emulationTimer === null) {
                const delay = session.game.asynchronous ? 100 : Math.max(1, session.frameMs * (1 - session.carry) -
                    Math.max(0, Date.now() - session.last));
                emulationTimer = setTimeout(() => { emulationTimer = null; checkSafety(); advanceGame(); }, delay);
                emulationTimer.unref();
            }
        }
        function syncIDriveCapture() {
            const want = mayRun() && useIDrive() && !session.paused && !gameMenu;
            if (want === grabbed) return;
            grabbed = want;
            idrive.setEnabled(want);
            if (ctx.controller) ctx.controller.grab(want);
            log.info('[GameStation] iDrive input ' + (want ? 'captured' : 'released') + ' mode=' + mode());
        }
        /** Input and the emulation timer go; the sound route and stream stay for a while after a pause (`keepSound`),
         * so the sound is back at once on resume, and go at once when the game ends or GameStation leaves the screen. */
        function releasePlay(keepSound) {
            if (keepSound) audio.hold();
            else audio.stop();
            clearTimeout(emulationTimer);
            emulationTimer = null;
            touch.down = false;
            if (session && session.game.releaseInput) session.game.releaseInput();
            server.releasePads();
            syncIDriveCapture();
        }
        function stopTone() {
            if (!tone) return;
            clearInterval(tone.timer);
            toneResult = audio.diagnostics();
            toneResult.route = Object.assign({}, toneResult.route);
            tone = null;
            audio.stop();
            configureAudio();
        }
        function toggleTone() {
            if (tone) return stopTone();
            if (!parked() || !inFront() || page !== PAGE.DIAG) return;
            if (ctx.settings.get('audioOutput') === 'off') {
                say('Enable a Game Audio output before testing the speakers.', 'warn');
                return;
            }
            audioPage = true;
            metricsPage = 0;
            toneResult = null;
            const started = Date.now(), samples = new Float32Array(960);
            for (let i = 0; i < samples.length; i++) samples[i] = 0.12 * Math.sin(i * Math.PI / 48);
            audio.configure(true, 15, ctx.settings.get('audioOutput'));
            audio.setActive(true);
            tone = {generated: 0, timer: setInterval(() => {
                if (!parked() || !inFront() || page !== PAGE.DIAG || Date.now() - started >= 9000 || tone.generated >= 40) return stopTone();
                audio.setActive(true);
                if (audio.acceptsPcm() && audio.write({rate: 48000, left: samples})) tone.generated++;
            }, 20)};
        }
        function setDisplayMode(mode) {
            displayMode = mode;
            gameMenu = false;
            if (ctx.ui.text) ctx.ui.text('BTN_ACTION', mode === 'standard' || page !== PAGE.PLAY ? 'Play / Back' : 'Game menu');
        }
        function toggleGameMenu() {
            if (page !== PAGE.PLAY || !session || displayMode === 'standard' || !inFront()) return;
            gameMenu = !gameMenu;
            if (gameMenu && running) {
                running = false;
                session.hold();
                releasePlay(true);
                session.save();
            }
        }
        function openAudioDiagnostics() {
            open(PAGE.DIAG);
            audioPage = true;
            metricsPage = 0;
        }
        function quit() {
            stopTone();
            if (!session) return;
            session.stop();
            releaseImage(IMAGE);
            mirror.setActive(false, 'game closed');
            mirrorFrames.close(mirrorState);
            dropDirect();
            pictureRect = null;
            touch = {x: 0, y: 0, down: false};
            videoBuffer = null;
            log.info('[GameStation] stopped ' + session.kind + '/' + session.name);
            session = null; running = false;
            releasePlay();
        }
        function start(kind, name, preferJs) {
            if (!inFront()) return;
            if (!gameAllowed()) { say(lockHint(), 'warn'); return; }
            if (session && session.kind === kind && session.name === name) { open(PAGE.PLAY); return; }
            quit();
            let game = null, next = null;
            try {
                const spec = byId[kind];
                if (!spec) throw new Error('Unknown console');
                const bytes = spec.extensions.length ? library.read(kind, name) : null;
                const save = spec.battery && !spec.coreSaves ? library.loadSave(kind, name) : null;
                let videoFile = null, env = null;
                if (/Native$/.test(spec.core || '') || kind === 'nes' || spec.nativeCore) {
                    if (directAvailable()) {
                        videoFile = '/dev/shm/mgu-video-gs-' + process.pid + '-' + (++directSeq);
                        try { fs.unlinkSync(videoFile); } catch (_) { /* none left over */ }
                    }
                }
                if (OWN_DIRS.has(kind)) {
                    // The helper's cores read BIOS files from data/bios/<console> and (coreSaves)
                    // write their save files into data/saves/<console>.
                    const bios = library.biosStatus(kind);
                    if (bios && !bios.ready) throw new Error(spec.title + ' needs ' + bios.missing.join(', ') +
                        ': add it on the phone under BIOS files');
                    const saves = path.join(ctx.dataDir, 'saves', kind), system = path.join(ctx.dataDir, 'bios', kind);
                    [path.join(ctx.dataDir, 'saves'), saves, path.join(ctx.dataDir, 'bios'), system].forEach(dir => {
                        try { fs.mkdirSync(dir, 0o700); } catch (e) { if (e.code !== 'EEXIST') throw e; }
                    });
                    env = {GS_SYSTEM_DIR: system};
                    if (spec.coreSaves) env.GS_SAVE_DIR = saves;
                    if (kind === 'nds') env.GS_NDS_LAYOUT = ctx.settings.get('ndsLayout') === 'stacked' ? 'Top/Bottom' : 'Left/Right';
                    if (kind === 'neogeo') env.GS_NEOGEO_SYSTEM = bios.files.some(f => f.name === 'aes.zip' && f.present) ? 'aes' : 'mvs';
                }
                game = spec.create(bytes, (px, w, h) => {
                    if (!next) return;
                    if (!next.frame) log.info('[GameStation] first emulator image ' + w + 'x' + h);
                    next.paint(px, w, h);
                }, {
                    name, save, preferJs, videoFile, env, canAudio: () => mayRun() && audio.acceptsPcm(), keymap: ctx.settings.get('chip8Mapping'),
                    pointer: () => touch,
                    onVideo: (file, w, h, changed) => {
                        if (!next || session !== next) return;
                        if (!direct || direct.session !== next) {
                            direct = {session: next, file, width: w, height: h, client: null, registeredAt: 0, error: ''};
                            log.info('[GameStation] first direct video frame ' + w + 'x' + h);
                        }
                        direct.width = w; direct.height = h;
                        next.video = {width: w, height: h};
                        registerDirect(changed);
                    },
                    canRun: () => !!next && session === next && mayRun() && !next.paused,
                    pads: () => padsForMode(mode(), idrive.buttons(), server.pads()),
                    onFrame: (block, duration) => {
                        if (game.frameMs) next.frameMs = game.frameMs;
                        next.recordFrame(duration);
                        next.hasSave = !!byId[kind].coreSaves || !!game.sram();
                        fpsFrames++;
                        if (block && !next.paused) audio.write(block);
                        if (next.paused) { running = false; releasePlay(next.reason === 'user'); }
                    },
                    onError: message => {
                        if (!next || session !== next) return;
                        if ((kind === 'nes' || byId[kind].nativeCore) && !preferJs && !next.frames && mayRun()) {
                            log.warn('[GameStation] native ' + kind + ' startup failed, using the JavaScript core: ' + message);
                            quit();
                            start(kind, name, true);
                            return;
                        }
                        next.pause('error', message);
                        running = false;
                        releasePlay();
                        log.warn('[GameStation] native emulator: ' + message);
                    },
                });
                if (game.setAudioEnabled) game.setAudioEnabled(false);
                next = new Session(game, kind, name, {store: (k, n, b) => library.store(k, n, b),
                    audio: block => audio.write(block), canAudio: () => mayRun() && audio.acceptsPcm(), log,
                    overloadRatio: spec.overloadRatio});
                if (spec.states) next.romHash = crypto.createHash('sha256').update(bytes).digest('hex');
                if (save) say('In-game save loaded.');
            } catch (e) {
                if (game && game.stop) try { game.stop(); } catch (_) { /* half started */ }
                say('Could not start this game: ' + e.message, 'error');
                log.warn('[GameStation] start ' + kind + '/' + name + ': ' + e.message);
                return;
            }
            stopGpuTest();
            session = next;
            if (game.videoFile) {
                session.direct = true;
                direct = {session, file: game.videoFile, width: 0, height: 0, client: null, registeredAt: 0, error: ''};
            }
            outputDue = 0;
            session.title = game.title || title(name);
            session.hasSave = !!byId[kind].coreSaves || typeof game.sram === 'function' && !!game.sram();
            library.remember(kind, name);
            deleting = false; armed = null; fps = 0; fpsFrames = 0; fpsAt = Date.now();
            page = PAGE.PLAY;
            setDisplayMode(ctx.settings.get('startGamesFullscreen') === false ? 'standard' : configuredDisplay());
            log.info('[GameStation] started ' + kind + '/' + name);
        }
        function togglePause() {
            if (!session) return;
            if (!inFront()) return;
            if (session.paused && gameAllowed() && session.game.asynchronous && session.game.stopped) {
                const {kind, name, frames} = session;
                quit();
                start(kind, name, kind === 'nes' && !frames);
                return;
            }
            if (!gameAllowed()) { say(lockHint(), 'warn'); return; }
            if (videoIssue()) {
                if (gpu() && gpu().imageStats.error) gpu().dropImage(IMAGE);
                return;
            }
            if (gameMenu && !session.paused) {
                gameMenu = false;
                return;
            }
            session.toggle();
            gameMenu = session.paused && displayMode !== 'standard';
            if (session.paused) { running = false; releasePlay(true); }
        }

        /* ---------------- pages ---------------- */
        function open(next) {
            const leaving = page === PAGE.PLAY && next !== PAGE.PLAY && session;
            if (next !== PAGE.DIAG) { stopTone(); stopGpuTest(); }
            if (leaving) session.save();
            if (next !== page) notice = null;
            if (next !== PAGE.GAMES) { deleting = false; armed = null; arranging = false; arrangeSel = null; }
            page = next;
            if (next !== PAGE.PLAY) gameMenu = false;
            if (next !== PAGE.DIAG) { audioPage = false; metricsPage = 0; }
            if (ctx.ui.text) ctx.ui.text('BTN_ACTION', next === PAGE.PLAY && displayMode !== 'standard' ? 'Game menu' : 'Play / Back');
            if (leaving) { running = false; session.hold(); releasePlay(true); }
            if (next === PAGE.GAMES) refreshCounts();
        }
        /** The console cards in the order shown: the arranged one, or consoles with games first. */
        function shownConsoles(platforms) {
            const list = (platforms || PLATFORMS.map(p => Object.assign({count: counts[p.id] || 0}, p)))
                .map((p, index) => ({index: PLATFORMS.findIndex(q => q.id === p.id), id: p.id, short: p.short, count: p.count}));
            return consoleOrder.sort(list, order);
        }
        function refreshCounts() { counts = library.counts(); countsAt = Date.now(); }
        function entries() {
            const spec = PLATFORMS[platform];
            return library.list(spec.id).map(g => ({kind: g.kind, name: g.name, title: g.title,
                detail: (g.size >= 1048576 ? (g.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(g.size / 1024)) + ' KB') +
                    (g.saved ? '  ·  save kept' : '')}));
        }
        function listOf() {
            const all = entries(), pages = Math.max(1, Math.ceil(all.length / PAGE_SIZE));
            const index = Math.max(0, Math.min(pages - 1, listPage[platform] || 0));
            listPage[platform] = index;
            return {items: all.slice(index * PAGE_SIZE, index * PAGE_SIZE + PAGE_SIZE), page: index, pages,
                start: index * PAGE_SIZE, total: all.length};
        }
        function remove(item) {
            const key = item.kind + '/' + item.name;
            if (!armed || armed.key !== key || Date.now() - armed.at > 5000) { armed = {key, at: Date.now()}; return; }
            armed = null;
            if (session && session.kind === item.kind && session.name === item.name) quit();
            try {
                library.remove(item.kind, item.name);
                covers.remove(item.kind, item.name);
                say('Deleted ' + item.title + '.');
                log.info('[GameStation] deleted on the car: ' + key);
            } catch (e) { say('Could not delete: ' + e.message, 'error'); }
            refreshCounts();
            if (!counts[item.kind]) deleting = false;
        }
        function changeState(store) {
            if (!session || !session.romHash || !parked() || !inFront()) return;
            try {
                if (store) library.storeState(session.kind, session.romHash, slot, session.game.saveState());
                else {
                    session.game.loadState(library.loadState(session.kind, session.romHash, slot));
                    session.pause('user');
                    releasePlay(true);
                }
                say((store ? 'Saved slot ' : 'Loaded slot ') + slot + '.');
            } catch (e) {
                say('Save slot ' + slot + ': ' + e.message, 'warn');
                log.warn('[GameStation] save state: ' + e.message);
            }
        }
        const actions = {
            open,
            pictureRect: r => { pictureRect = r; },
            platform: i => {
                if (arranging) { arrangeSel = PLATFORMS[i] ? PLATFORMS[i].id : null; return; }
                platform = i; deleting = false; armed = null; open(PAGE.GAMES); browsing = true;
            },
            home: () => { deleting = false; armed = null; browsing = false; },
            // Arrange: pick a card, move it earlier / later; the order is kept in the data folder.
            arrange: () => { arranging = !arranging; arrangeSel = null; },
            arrangeMove: d => {
                if (!arrangeSel) return;
                const shown = shownConsoles().map(c => c.id);
                order = consoleOrder.move(shown, arrangeSel, d);
                try { consoleOrder.save(ctx.dataDir, order); } catch (e) { log.warn('[GameStation] console order: ' + e.message); }
                homePage = Math.floor(order.indexOf(arrangeSel) / 10);
            },
            arrangeReset: () => {
                order = null; arrangeSel = null;
                try { consoleOrder.save(ctx.dataDir, null); } catch (e) { log.warn('[GameStation] console order: ' + e.message); }
            },
            homeTurn: d => { homePage = Math.max(0, homePage + d); },
            turn: d => { listPage[platform] = (listPage[platform] || 0) + d; },
            play: item => start(item.kind, item.name),
            resumeLast: () => { const l = library.last(); if (l) start(l.kind, l.name); else say('The last game is no longer on the car.', 'warn'); },
            toggleDelete: () => { deleting = !deleting; armed = null; },
            remove,
            togglePause,
            gameMenu: toggleGameMenu,
            fullscreen: () => setDisplayMode(displayMode === 'standard' ?
                (configuredDisplay() === 'standard' ? 'fullscreen' : configuredDisplay()) : 'standard'),
            toggleAudio: () => {
                if (ctx.settings.get('audioOutput') === 'off') {
                    ctx.settings.set('audioOutput', 'auto');
                    ctx.settings.set('audioEnabled', true);
                } else ctx.settings.set('audioEnabled', !audioOn());
                configureAudio();
            },
            volume: delta => {
                ctx.settings.set('audioVolume', Math.max(0, Math.min(100, (Number(ctx.settings.get('audioVolume')) || 0) + delta)));
                configureAudio();
            },
            audioDiagnostics: () => {
                if (audioPage) { stopTone(); audioPage = false; metricsPage = 0; }
                else openAudioDiagnostics();
            },
            tone: toggleTone,
            gpuTest: () => gpuTest ? stopGpuTest() : parked() && startGpuTest(0, false),
            gpuMotion: () => { if (gpuTest) startGpuTest(gpuTest.index, !gpuTest.moving); },
            gpuSize: () => { if (gpuTest) startGpuTest((gpuTest.index + 1) % SIZES.length, gpuTest.moving); },
            metricsScroll: d => { metricsPage = Math.max(0, Math.min(audioPage ? 1 : 2, metricsPage + d)); },
            nextSlot: () => { slot = slot % 3 + 1; },
            storeState: () => changeState(true),
            loadState: () => changeState(false),
            logScroll: d => { logPage = Math.max(0, Math.min(Math.max(0, Math.ceil(events.length / 7) - 1), logPage + d)); },
            logClear: () => { events = []; logPage = 0; },
            refresh: refreshCounts,
            quit: () => { quit(); open(PAGE.GAMES); },
            nextMode: () => {
                const next = MODE_ORDER[(MODE_ORDER.indexOf(configuredMode()) + 1) % MODE_ORDER.length];
                ctx.settings.set('controllerMode', next);
            },
        };

        /* ---------------- phones ---------------- */
        function isPhonePlayer(player) {
            if (player === 1) return !useIDrive();
            return !!session && byId[session.kind].players > 1 && (mode() === 'phones' || mode() === 'hybrid');
        }
        function phoneState() {
            return {title: session ? session.title : '', kind: session ? session.kind : '',
                paused: !!(session && (session.paused || !mayRun())), moving: lock() === 'moving', blocked: !gameAllowed(),
                lock: lock(), gameMenu: page === PAGE.PLAY && displayMode !== 'standard', controllerMode: mode(), players: session ? byId[session.kind].players : 2,
                sound: audioOn() && ctx.settings.get('audioOutput') === 'phone'};
        }
        server = new ControllerServer(ctx.dataDir, {
            upload: (kind, name) => { refreshCounts(); say('Game added from a phone: ' + name); },
            covers,
            cover: (kind, name) => say('Cover added from a phone: ' + name),
            removing: (kind, name) => { if (session && session.kind === kind && session.name === name) quit(); },
            removed: (kind, name) => { covers.remove(kind, name); refreshCounts(); say('Deleted from a phone: ' + name); },
            sound: (player, on) => log.info('[GameStation] phone P' + player + ' game sound ' + (on ? 'on' : 'off')),
            command: (player, msg) => {
                if (!session || !isPhonePlayer(player)) return;
                if (msg.type === 'gameMenu') return toggleGameMenu();
                if (msg.type === 'resume' && gameMenu && gameAllowed() && inFront()) return togglePause();
                if (!mayRun()) return;
                if (msg.type === 'pause' && !session.paused) togglePause();
                else if (msg.type === 'resume' && session.paused) togglePause();
            },
            state: phoneState,
            acceptsButtons: player => mayRun() && !session.paused && isPhonePlayer(player),
            diagnosticLog: () => events.join('\n'),
        }, log, {library});
        try { server.start(); }
        catch (e) { server.error = e.message; log.warn('[GameStation] phone server: ' + e.message); }

        /* ---------------- the HMI's bar, the header's tabs ---------------- */
        ctx.ui.onClick('BTN_PLATFORM', () => actions.platform((platform + 1) % PLATFORMS.length));
        ctx.ui.onClick('BTN_ACTION', () => {
            if (page === PAGE.PLAY && session) return displayMode === 'standard' ? togglePause() : toggleGameMenu();
            const list = listOf();
            if (session) return open(PAGE.PLAY);
            const last = library.last();
            if (last) return start(last.kind, last.name);
            if (list.items[0]) return start(list.items[0].kind, list.items[0].name);
            say('No games yet. Open Controllers to add one from a phone.');
        });
        ctx.ui.onClick('BTN_PAIR', () => open(page === PAGE.PADS ? (session ? PAGE.PLAY : PAGE.GAMES) : PAGE.PADS));
        ctx.ui.onClick('BTN_DIAG', () => open(page === PAGE.DIAG ? (session ? PAGE.PLAY : PAGE.GAMES) : PAGE.DIAG));
        const onPicture = (x, y) => !!pictureRect && x >= pictureRect.x && x < pictureRect.x + pictureRect.w &&
            y >= pictureRect.y && y < pictureRect.y + pictureRect.h;
        if (ctx.onTap) ctx.onTap((x, y) => {
            if (session && byId[session.kind].touch && onPicture(x, y)) return;      // the DS touch screen
            if (x >= 0 && x < W && (y >= 52 || displayMode === 'absolute')) toggleGameMenu();
        });
        // Touch on the game picture is the DS stylus (pointer coordinates over the whole picture).
        if (typeof ctx.onTouch === 'function') ctx.onTouch((phase, x, y) => {
            if (!mayRun() || session.paused || !byId[session.kind].touch || !pictureRect) { touch.down = false; return; }
            if (phase === 3 || !onPicture(x, y)) { touch.down = false; return; }
            touch = {x: (x - pictureRect.x) / pictureRect.w, y: (y - pictureRect.y) / pictureRect.h, down: true};
        });
        // The Games tab always opens the console overview.
        if (typeof ctx.onTab === 'function') ctx.onTab(i => { if (i === PAGE.GAMES) { browsing = false; deleting = false; } open(i); });
        let usingPassengerMode = false;
        checkSafety = () => {
            if (!parked() || !inFront()) { stopTone(); stopGpuTest(); }
            if (!parked()) mirror.setActive(false, 'vehicle not parked');
            const passengerMode = passengerPlay();
            if (passengerMode !== usingPassengerMode) {
                usingPassengerMode = passengerMode;
                if (session && session.game.releaseInput) session.game.releaseInput();
                touch.down = false;
                server.releasePads();
                server.broadcast(phoneState());
            }
            if (running && !mayRun()) {
                if (page === PAGE.PLAY && displayMode !== 'standard' && !inFront()) {
                    gameMenu = true;
                    session.pause('user');
                }
                running = false;
                session.hold();
                releasePlay();
                session.save();
            }
            // Off screen or no longer allowed: a sound route held through a pause goes at once (the radio returns).
            if (audio.holding() && (!inFront() || !gameAllowed())) audio.stop();
            syncIDriveCapture();
        };
        if (ctx.ui.onFocus) ctx.ui.onFocus(checkSafety);
        ctx.ui.onVisible(name => { if (name === 'MAIN') checkSafety(); });
        const safetyTimer = setInterval(checkSafety, 100);
        safetyTimer.unref();

        let exited = false;
        function shutdown() {
            if (exited) return audio.routeJob;
            exited = true;
            clearInterval(safetyTimer);
            clearTimeout(emulationTimer);
            stopGpuTest();
            quit();
            mirror.close();
            server.stop();
            process.removeListener('exit', shutdown);
            return audio.stop();
        }
        process.on('exit', shutdown);
        if (ctx.onShutdown) ctx.onShutdown(shutdown);

        /* ---------------- what the pages show ---------------- */
        function players() {
            const phone = server.status();
            const live = idrive.live();
            const knob = {label: 'iDrive controller', ok: live, wait: !live, state: live ? 'Ready' : 'Turn or press the knob'};
            const phoneRow = i => ({label: 'Phone (player ' + (i + 1) + ')', ok: phone[i], wait: !phone[i],
                state: phone[i] ? 'Connected' : 'Scan the code in Controllers'});
            const cpu = {label: 'Not used', ok: true, state: 'Single player setup'};
            const m = mode();
            if (session && byId[session.kind].players === 1)
                return [useIDrive() ? knob : phoneRow(0), {label: 'Not used', ok: true, state: 'One-player core'}];
            return [m === 'idrive' || m === 'hybrid' ? knob : phoneRow(0), m === 'phones' || m === 'hybrid' ? phoneRow(1) : cpu];
        }
        function help() {
            if (!useIDrive()) return '';
            const cw = KEY_NAMES[idrive.turnClockwise] || 'B', ccw = KEY_NAMES[idrive.turnCounterclockwise] || 'X';
            if (session && session.kind === 'chip8') return 'iDrive keypad uses the selected mapping. A phone shows all 16 keys.';
            if (session && (session.kind === 'sms' || session.kind === 'gg'))
                return 'iDrive: push = D-pad, press = 1, turn mapped to B = 2, double press = ' +
                    (session.kind === 'sms' ? 'PAUSE.' : 'START.');
            if (session && session.kind === 'n64')
                return 'iDrive: push = control stick · press = A · double press = START · C buttons, Z and an analog stick come from a phone or controller.';
            return 'iDrive: push = D-pad · press = A · hold = SELECT · double press = START · turn right = ' + cw + ' · turn left = ' + ccw + '.';
        }
        function pads() {
            const net = server.net, listening = !!server.listening, m = mode(), phone = server.status();
            const ready = net.ready && listening && !!server.address;
            const blocked = server.error ? 'Phone server: ' + server.error :
                !listening ? 'The phone server is starting.' :
                !net.known ? 'Install "GameStation Phone Port" (mgu-game-net) from MGU Store, or phones cannot reach the car.' :
                !net.ready ? 'Opening the Wi-Fi port for the phones' + (net.error ? ': ' + net.error : '...') :
                !server.address ? 'Could not detect the address of BMW Wi-Fi.' : '';
            const link = i => listening ? server.url(i + 1) : null;
            const idriveP1 = m === 'idrive' || m === 'hybrid', p2Used = m === 'phones' || m === 'hybrid';
            const slots = [
                idriveP1 ? {role: 'iDrive plays. This phone code only adds games.', link: link(0), locked: blocked,
                    ok: idrive.live(), wait: !idrive.live(), state: idrive.live() ? 'iDrive ready' : 'iDrive: turn or press the knob'} :
                    {role: 'Controller and adding games', link: link(0), locked: blocked, ok: phone[0], wait: !phone[0],
                        state: phone[0] ? 'Phone connected' : 'Waiting for a phone'},
                p2Used ? {role: 'Controller and adding games', link: link(1), locked: blocked, ok: phone[1], wait: !phone[1],
                    state: phone[1] ? 'Phone connected' : 'Waiting for a phone'} :
                    {role: 'Not a controller in this setup. Adds games.', link: link(1), locked: blocked, ok: true,
                        state: ''},
            ];
            const rows = [
                {name: 'Wi-Fi port', state: net.ready ? 'ok' : net.known ? 'wait' : 'bad',
                    value: net.ready ? 'Open (mgu-game-net)' : net.known ? (net.error || 'Opening...') : 'mgu-game-net not installed'},
                {name: 'Phone server', state: listening ? 'ok' : server.error ? 'bad' : 'wait',
                    value: listening ? (server.address || 'No BMW Wi-Fi address') + ':' + server.port : server.error || 'Starting'},
                {name: 'iDrive', state: !useIDrive() ? 'off' : idrive.live() ? 'ok' : 'wait',
                    value: !useIDrive() ? 'Not used in this setup' : idrive.live() ? 'Knob events received' : 'No knob events yet'},
                {name: 'Vehicle', state: gameAllowed() ? 'ok' : lock() === 'moving' ? 'bad' : 'wait',
                    value: passengerPlay() ? 'Passenger play, phone controllers' : parked() ? 'Parked, games allowed' : lockHint()},
                {name: 'Game sound', state: !audioOn() ? 'off' : ctx.settings.get('audioOutput') !== 'phone' ? 'ok' : server.soundListening() ? 'ok' : 'wait',
                    value: !audioOn() ? 'Off in Settings' : ctx.settings.get('audioOutput') === 'legacy' ? 'Previously configured PCM' :
                        ctx.settings.get('audioOutput') !== 'phone' ? 'Car speakers' : server.soundListening() ? 'Playing on a phone' : 'Tap Sound on a phone'},
                {name: 'Game', state: session ? 'ok' : 'off', value: session ? session.title + (session.paused ? ' (paused)' : '') : 'None running'},
            ];
            return {mode: m, slots, rows, ready, blocked};
        }
        /** Cluster / HUD mirror: on while a game runs (parked, not paused); a small picture every 66 ms. */
        function serviceMirror(now) {
            mirror.configure(ctx.settings.get('mirror'));
            mirror.setActive(parked() && mayRun() && !session.paused, 'game paused or closed');
            if (mirror.active && now >= mirrorDue) {
                mirrorDue = now + MIRROR_EVERY_MS;
                let pic = null;
                if (session.direct && direct && direct.session === session) pic = mirrorFrames.fromVideoFile(direct.file, mirrorState);
                else if (session.frame) {
                    const f = session.frame;
                    pic = mirrorFrames.fromRgba(f.pixels, f.width, f.height, mirrorBuffer);
                    if (pic) mirrorBuffer = pic.frame;
                }
                if (pic) mirror.frame(pic.frame, pic.w, pic.h);
            }
            mirror.tick();
        }
        function pacingText() {
            const p = session && typeof session.game.pacing === 'function' ? session.game.pacing() : null;
            if (!p) return session ? 'JavaScript core (' + byId[session.kind].core + ')' : '-';
            return p.skipped + ' frames without picture to keep up / ' + p.resyncs + ' clock restarts' +
                (p.canSkip ? '' : ' (helper before 0.6.0: no catch-up frames)');
        }
        function diagnostics() {
            const d = audio.diagnostics(), memory = process.memoryUsage(), phones = server.status();
            const rows = [
                ['GameStation', ctx.spec.version],
                ['Core / ROM', session ? session.kind + ' / ' + session.name : 'None'],
                ['Core / version', session ? (session.kind === 'nes' && session.game.asynchronous ? 'FCEUmm fb919fb / Native' :
                    byId[session.kind].nativeCore && session.game.asynchronous ? byId[session.kind].nativeCore : byId[session.kind].core) : '-'],
                ['Emulated FPS', session ? fps + ' FPS / ' + Math.round(fps * session.frameMs / 10) + '% speed' : 'Idle'],
                ['Frame time', session ? session.average().toFixed(1) + ' ms avg / ' + session.maximum().toFixed(1) + ' ms max' +
                    (session.game.asynchronous ? ' (helper round trip)' : '') : '-'],
                ['Frame pacing', pacingText()],
                ['Memory', Math.round(memory.rss / 1048576) + ' MB RSS / ' + Math.round(memory.heapUsed / 1048576) + ' MB JS'],
                ['App CPU', cpuPercent + '% of one CPU (JS process)'],
                ['Frame buffer', session && session.frame ? session.frame.width + 'x' + session.frame.height +
                    ' / ' + (session.frame.pixels.byteLength + (videoBuffer ? videoBuffer.length : 0)) + ' B current + staged' : '-'],
                ['Renderer', gpuActive() ? (gpu().native ? 'GPU / mgu-render/1' : 'GPU / legacy ' + gpu().protocolVersion) : 'HMI'],
                ['Capabilities', gpu() && gpu().info ? Object.keys(gpu().info).filter(k => gpu().info[k] === true).join(', ') : '-'],
                ['Image output', videoFps + ' queued FPS / ' + (gpu() ? gpu().imageStats.submitted : 0) + ' total'],
                ['Discarded images', session ? session.discarded + ' before staging' : '-'],
                ['Queue pressure', gpu() ? gpu().imageStats.deferred + ' deferred attempts' : '-'],
                ['Upload enqueue', gpu() ? gpu().imageStats.enqueueMs.toFixed(2) + ' ms (client)' : '-'],
                ['Renderer stats', gpu() && gpu().stats ? gpu().stats.fps + ' UI FPS / ' + (gpu().stats.avgUs / 1000).toFixed(2) + ' ms avg' : 'Unavailable'],
                ['Image presentation', 'Unobservable / verify on display'],
                ['Last video error', gpu() && gpu().imageStats.error || (videoIssue() ? videoIssue().title : 'None')],
                ...mirror.rows().map(row => [row.name + ' mirror', row.value]),
                ['Network', server.error || (server.address || 'Wi-Fi address unavailable') + ' / port ' +
                    (server.net.ready ? 'open' : 'closed')],
                ['Controllers', mode() + ' / ' + phones.filter(Boolean).length + ' phone(s) online'],
                ['Storage', session && session.romHash ? 'Save states (3 slots)' : session && session.hasSave ? 'Battery RAM' : 'ROM library'],
            ];
            const route = d.route;
            const stream = toneResult || d;
            const audioRows = [
                ['Audio output', d.backend + ' / ' + d.state],
                ['Phone sound', d.phone.listening ? 'On / ' + d.phone.sent + ' frames sent / ' + d.phone.drops + ' dropped' : 'Off (tap Sound on a paired phone)'],
                ['BMW source', route.source ? route.source + ' / ID ' + route.sourceID + (route.device ? ' / ' + route.device : '') : 'Not yet discovered'],
                ['Audio service', require('./audio_socket').serviceUp() ? 'mgu-gamestation-audio running' : 'Not running (Store tool mgu-gamestation-audio 0.4.1)'],
                ['BMW sink', route.sink ? route.sink + ' / ID ' + route.sinkID : '-'],
                ['Connection', route.state + (route.connectionID ? ' / ID ' + route.connectionID : '')],
                ['ALSA endpoint', d.device || '-'],
                ['Input / output', (d.inputRate || '-') + ' Hz / ' + d.rate + ' Hz ' + d.format],
                ['PCM frames', d.received + ' received / ' + d.queued + ' queued / ' + d.written + ' written'],
                ['PCM blocks', d.blocks + ' queued / ' + d.overflows + ' dropped'],
                ['ALSA queue', d.deviceMs === null ? d.targetMs + ' ms requested' :
                    d.deviceMs.toFixed(1) + ' ms pending / ' + d.bufferMs.toFixed(1) + ' ms buffer / ' + d.periodMs.toFixed(1) + ' ms period'],
                ['PCM interruptions', d.underruns + ' underruns / ' + d.droppedFrames + ' dropped samples'],
                ['Elastic queue', d.queueMs === null ? (d.held ? 'Held during pause' : 'Helper before 0.4.0 or idle') :
                    d.queueMs.toFixed(0) + ' + ' + (d.deviceMs || 0).toFixed(0) + ' ms of ' + d.latencyTargetMs.toFixed(0) + ' ms / ' +
                    (d.ratePpm > 0 ? '+' : '') + d.ratePpm + ' ppm / ' + d.helperState + (d.held ? ' / held' : '')],
                ['Gaps bridged', d.starved === null ? '-' : d.starved + ' / ' + (d.silenceMs / 1000).toFixed(1) + ' s silence / ' + d.restarts + ' restarts'],
                ['Last audio error', d.error || 'None'],
                ['Test signal', tone || toneResult ? '960 samples generated / ' + stream.blocks + ' blocks queued' : 'Not started'],
                ['Test ALSA device', stream.opened ? 'Opened' : 'Unconfirmed'],
                ['Test BMW link', stream.route.state],
                ['Test PCM written', stream.written],
                ['Audible in car', 'Manual confirmation pending'],
            ];
            const shown = audioPage ? audioRows : rows;
            const end = Math.max(0, events.length - logPage * 7);
            return {audioPage, rows: shown.slice(metricsPage * METRICS_ROWS, (metricsPage + 1) * METRICS_ROWS), lines: events.slice(Math.max(0, end - 7), end), slot, states: !!(session && session.romHash),
                tone: !!tone, logPage, gpuTest: gpuTest && {
                    w: gpuTest.w, h: gpuTest.h, moving: gpuTest.moving, id: TEST_IMAGE, displayReady: gpuActive(),
                    status: !gpuTest.registered ? 'Preparing RGBA buffer' : !gpuActive() ? 'Registered / GPU inactive' :
                        gpu().imageUnavailable() || gpu().imageStats.error ||
                        (gpu().sent.image.has(TEST_IMAGE) ? 'Queued to renderer / verify on display' : 'RGBA buffer registered in app'),
                }};
        }
        function viewModel() {
            if (notice && Date.now() > notice.until) notice = null;
            if (armed && Date.now() - armed.at > 5000) armed = null;
            if (Date.now() - countsAt > 10000) refreshCounts();
            const last = library.last();
            const m = {page, allowed: gameAllowed(), parked: parked(), lock: lock(), lockHint: lockHint(), notice,
                platform, deleting, armed: armed && armed.key,
                running: session ? {kind: session.kind, name: session.name} : null,
                last: last && !(session && session.kind === last.kind && session.name === last.name) ? last : null,
                platforms: PLATFORMS.map(p => Object.assign({count: counts[p.id] || 0}, p)),
                game: null};
            if (session) {
                const f = session.direct ? session.video : session.frame, spec = byId[session.kind];
                m.game = {title: session.title, platform: spec.title.toUpperCase(), paused: session.paused,
                    reason: session.reason, detail: session.detail || '', focus: inFront(),
                    videoIssue: videoIssue(),
                    width: f ? f.width : 0, height: f ? f.height : 0, players: players(), help: help(),
                    saved: !!session.hasSave, states: !!session.romHash, audio: audio.diagnostics().state,
                    scale: ctx.settings.get('videoScale'), displayMode, gameMenu,
                    audioOn: audioOn(), volume: Number(ctx.settings.get('audioVolume')) || 0,
                    fps: running ? fps : undefined, videoFps: session.direct ? fps : videoFps, direct: !!session.direct,
                    touch: !!spec.touch};
            }
            if (page === PAGE.GAMES && !browsing) {
                coverUploads = 0; consoleUploads = 0;
                m.home = true;
                m.homePage = homePage;
                const asked = [];
                const playingKind = session ? session.kind : null;
                m.consoles = shownConsoles(m.platforms).map(c => Object.assign(c, {playing: playingKind === c.id}));
                m.arranging = arranging; m.arrangeSel = arrangeSel; m.customOrder = !!order;
                const pages = Math.max(1, Math.ceil(m.consoles.length / 10));
                homePage = m.homePage = Math.min(pages - 1, homePage);
                m.consoles.slice(homePage * 10, homePage * 10 + 10).forEach(c => {
                    const games = c.count ? library.list(c.id).slice(0, 3) : [];
                    games.forEach(g => asked.push(g));
                    c.covers = games.map(g => coverFor(g.kind, g.name));
                    c.art = consolePicture(c.id);
                });
                const back = session ? {kind: session.kind, name: session.name, title: session.title, running: true,
                    state: session.paused ? 'PAUSED' : 'RUNNING'} : last ? Object.assign({}, last, {state: 'LAST PLAYED'}) : null;
                if (back && byId[back.kind]) {
                    m.resume = Object.assign(back, {console: byId[back.kind].short, tag: byId[back.kind].tag,
                        cover: coverFor(back.kind, back.name) || consolePicture(back.kind)});
                    asked.push({kind: back.kind, name: back.name});
                }
                askCovers(asked);
            } else if (page === PAGE.GAMES) {
                m.list = listOf();
                coverUploads = 0;
                m.list.items = m.list.items.map(item => Object.assign({}, item, {cover: coverFor(item.kind, item.name)}));
                askCovers(m.list.items);
            }
            if (page === PAGE.PADS) m.pads = pads();
            if (page === PAGE.DIAG) m.diagnostics = diagnostics();
            return m;
        }

        ctx.loop('MAIN', 30, () => {
            if (exited) return;
            const now = Date.now();
            audio.service();
            server.poll();
            checkSafety();
            if (!session || emulationTimer === null) advanceGame();
            if (direct && direct.session === session) registerDirect(false);
            if (session && !session.direct && page === PAGE.PLAY && now + 1 >= outputDue) {
                const selected = Number(ctx.settings.get('videoFpsLimit'));
                const limit = selected === 20 || selected === 30 || selected === 60 ? selected :
                    now < videoBusyUntil || session.average() > session.frameMs ? 20 : 30;
                const pic = session.take();
                if (pic) {
                    // JS cores reuse their output arrays on each tick. Keep the selected version stable.
                    const bytes = pic.width * pic.height * 4;
                    if (!videoBuffer || videoBuffer.length !== bytes) videoBuffer = Buffer.allocUnsafe(bytes);
                    videoBuffer.set(pic.pixels);
                    if (!imageById.has(IMAGE)) log.info('[GameStation] first emulator image registered');
                    setImage(IMAGE, pic.width, pic.height, videoBuffer, false);
                    const period = 1000 / limit;
                    outputDue = Math.max(outputDue + period, now + period - 1);
                }
            }
            serviceMirror(now);
            if (gpuTest && page === PAGE.DIAG && parked() && inFront() && (!gpuTest.due || (gpuTest.moving && now >= gpuTest.due))) {
                testImage(gpuTest.pixels, gpuTest.w, gpuTest.h, gpuTest.phase);
                setImage(TEST_IMAGE, gpuTest.w, gpuTest.h, gpuTest.pixels, true);
                gpuTest.registered = true;
                gpuTest.phase += 3;
                gpuTest.due = now + 67;
            }
            const client = gpu(), video = client && client.imageStats;
            if (session && client && client.sent.image.has(IMAGE) && !session.imageSubmitted) {
                session.imageSubmitted = true;
                log.info('[GameStation] first emulator image queued to renderer');
            }
            if (client !== lastGpu) {
                lastGpu = client;
                lastSubmitted = lastDeferred = 0;
                videoBusyUntil = 0;
            }
            if (now - fpsAt >= 1000) {
                const elapsed = now - fpsAt, usage = process.cpuUsage(cpu);
                const state = gpuActive() ? (client.native ? 'mgu-render/1' : 'upstream') +
                    (client.imageUnavailable() ? ' / pixel transport unavailable' : ' / pixel transport available') : 'HMI';
                if (state !== rendererState) {
                    rendererState = state;
                    log.info('[GameStation] renderer ' + state);
                }
                const issue = videoIssue(), problem = issue ? issue.title + ' / ' + issue.detail : '';
                if (problem !== lastIssue) {
                    lastIssue = problem;
                    if (problem) log.warn('[GameStation] ' + problem);
                }
                fps = Math.round(fpsFrames * 1000 / elapsed);
                fpsFrames = 0;
                // Every half minute of play, how the native core kept time (for logs in issue reports).
                const pacing = running && pacingText();
                if (pacing && now - pacingLogAt >= 30000 && pacing !== pacingLogged) {
                    pacingLogAt = now;
                    pacingLogged = pacing;
                    log.info('[GameStation] ' + fps + ' FPS, pacing: ' + pacing);
                }
                fpsAt = now;
                cpu = process.cpuUsage();
                cpuPercent = Math.round((usage.user + usage.system) / (elapsed * 10));
                videoFps = video ? Math.round((video.submitted - lastSubmitted) * 1000 / elapsed) : 0;
                if (video && video.deferred > lastDeferred) videoBusyUntil = now + 3000;
                lastSubmitted = video ? video.submitted : 0;
                lastDeferred = video ? video.deferred : 0;
            }
            if (now - lastBroadcast >= 1000) { lastBroadcast = now; server.broadcast(phoneState()); }
            const m = viewModel(), g = m.game;
            // Absolute fullscreen: the game alone on the whole screen while it runs; the menu brings the header back.
            if (typeof ctx.bare === 'function') ctx.bare(m.page === PAGE.PLAY && !!g && g.displayMode === 'absolute' && !g.gameMenu &&
                m.allowed && !g.paused && g.focus && !g.videoIssue);
            const cv = ui.draw(ctx.canvas(W, H), ctx.theme(), m, actions);
            return ctx.ui.image('MAIN_GFX', cv);
        });
    },
});
