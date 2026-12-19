# Game Station 0.18.0

GameStation runs retro games offline on BMW iDrive 7 with the MGU Node.js 8 OAP runtime. The BMW screen renders the games. The app-menu icon uses 98 × 81 visible artwork centred in its 140 × 140 transparent canvas. Phones provide controls and ROM management over the car's local Wi-Fi. Bring your own legally obtained ROMs.

## Passenger play while moving

Enable **Settings → Passenger play while moving (phone)** to let passengers continue playing on the centre display with a paired phone or a gamepad connected to that phone. The option defaults to off. While moving, the app temporarily switches iDrive gameplay to phone input and restores your controller setup once parked. The centre display and phone show the passenger-play status. Cluster and HUD mirroring, speaker and GPU tests, and manual save-state controls stay parked-only. A missing, invalid or stale speed signal pauses the game in either mode.

## New in 0.18.0: eleven more consoles, BIOS files from the phone

GameStation 0.18.0 requires **GameStation Retro Cores 0.7.0**. New consoles, all marked experimental:

| Console | Core | Game files | BIOS (phone → Games → BIOS files) |
|---|---|---|---|
| PC Engine SuperGrafx | Beetle SuperGrafx | `.sgx` | – |
| PC Engine CD / TurboGrafx-CD | Beetle SuperGrafx | `.chd` | `syscard3.pce` (required) |
| Atari Lynx | Handy | `.lnx` | `lynxboot.img` (optional) |
| ColecoVision | Gearcoleco | `.col` | `colecovision.rom` (required) |
| Vectrex | vecx | `.vec` | – (Mine Storm built in) |
| Atari 5200 | Atari800 | `.a52` | – (Altirra OS built in) |
| Atari 400/800/XL/XE | Atari800 | `.xex`, `.atr`, `.car` | – (Altirra OS built in) |
| Pokémon mini | PokeMini | `.min` | `bios.min` (optional) |
| Neo Geo AES / MVS | Geolith | `.neo` (up to 256 MiB) | `aes.zip` or `neogeo.zip` (required) |
| Neo Geo CD | Geolith | `.chd` | `neocdz.zip` (required) |
| Sega Mega-CD / Sega CD | ClownMDEmu | `.chd`, `.iso` (data discs) | – (HLE BIOS) |

- **BIOS files.** The phone's Games panel has a **BIOS files** section: pick the file under its usual name (any letter case); the name says which console it is for, its size (or zip header) is checked, and it is stored in `data/bios/<console>`. The list shows which files each console has and which are missing. A console whose required BIOS is missing does not start and says which file to add. Bring your own BIOS dumps; none are included.
- **Disc images for several consoles.** `.chd` fits PlayStation, PC Engine CD, Neo Geo CD and Mega-CD, `.iso` PlayStation and Mega-CD: the phone asks which console the file is for, and the car checks the image (CHD header, the Mega-CD system ID, the `.neo` header).
- **Saves.** SuperGrafx, PC Engine CD and ColecoVision keep battery saves like the other consoles. Lynx, Pokémon mini, Neo Geo (memory card), Neo Geo CD and Mega-CD (backup RAM) write their own save files into `data/saves/<console>` when the game ends, like the DS.
- **Buttons.** The phone pad shows each console's names: I / II / RUN on PC Engine consoles, OPT 1 / OPT 2 / PAUSE on the Lynx, the keypad 1–4 / * / # on the ColecoVision, buttons 1–4 on the Vectrex, FIRE / OPTION on the Atari computers, C / SHAKE on the Pokémon mini, A–D and COIN on the Neo Geo. Paired controllers follow RetroArch's layout (Neo Geo A–D on bottom, right, left, top).
- **Console pictures** for PC Engine CD, Lynx, ColecoVision, Atari 5200, Atari 800, Neo Geo AES, Neo Geo CD and Mega-CD (Evan-Amos, public domain). SuperGrafx, Vectrex and Pokémon mini have only CC BY-SA photos on Commons, so their cards show the name only. With 28 consoles the overview has three pages.
- **Older Retro Cores tool.** A new console with Retro Cores 0.6.x installed says that it needs Retro Cores 0.7.0 from the MGU Store instead of failing in the core.

Tested on an x86-64 PC with small test programs: Lynx, Vectrex, Pokémon mini, ColecoVision, Atari 5200/800, SuperGrafx and a Mega-CD disc header start and run at 0.2–1.7 ms per frame. Real PC Engine CD, Neo Geo and Neo Geo CD games (they need their BIOS) and Mega-CD game speed on the MGU are not tested yet. Left out on purpose: home computers that need a keyboard (C64, Amiga, DOS), the Jaguar (too slow without a JIT for the MGU's Atom), and the 32X (its only libretro core, PicoDrive, is non-commercial).

## New in 0.17.2: car sound no longer fails at the endpoint check

GameStation 0.17.2 requires **GameStation PCM Output 0.4.1**. Since 0.16.3 every attempt ended with `audio: ALSA endpoint: probe timed out` and then `GameStation route release unconfirmed`, and after the second attempt the sound stayed off. Measured on an MGU over the bridge, the SmartX endpoint `CarLifeMedia_CF_48_STEREO` was never the problem: the helper opened and negotiated it in about 50 ms, with or without a connected route. Afterwards the helper process stayed alive for another 10 s: the SmartX plugin brings BMW's logging library (DLT), which the service user `nobody` cannot reach, and at exit it retries for 10 s. GameStation waited for that exit and gave up after 5 s.

- **The endpoint check ends at the helper's status line**, not at its exit. This already works with PCM Output 0.4.0.
- **PCM Output 0.4.1 ends at once** after it has closed the endpoint (it skips the logging library's exit handler), so no helper lingers for 10 s after a probe or after a game.
- **The endpoint is checked again before the route is connected**, so a failing check never takes the speakers from the radio. 0.16.5 had moved the check behind the connect because of the same timeout.
- **Releasing the route waits up to 3 s** for AudioManager to confirm the disconnect (was 360 ms). The head unit was very busy during the test (load average about 38), and the disconnect was reported as unconfirmed.
- Not yet confirmed in a car: the sound itself through the connected CarLifeMedia route. If it stays silent, the log now gets past the check and shows the next step (`audio: ALSA device opened in … ms`, **Diagnostics → Audio diagnostics**).

## New in 0.17.1: sound engine overhauled

GameStation 0.17.1 requires **GameStation PCM Output 0.4.0** and **GameStation Retro Cores 0.6.1**. Compared with how other players feed a live sound card (RetroArch's dynamic rate control, Moonride's PCM worker, Active Sound's clock-paced producer), GameStation's path had no reserve and gave up at every hiccup:

- **No more restarts after a hiccup.** The app closed the PCM stream whenever 120 ms passed without a block (a busy frame, a save, the catch-up of 0.17.0) and the helper quit by itself after 160 ms without input. Every hiccup therefore meant a new SmartX connection, which can take seconds, and the sound was gone meanwhile. Now the stream stays open: the helper plays silence through a gap (faded out and in over 4 ms, so it does not click) and continues as soon as blocks arrive again. It only ends after 30 s without input. An older helper that still ends after 160 ms is restarted at once on the same route, without the error back-off.
- **An elastic queue in front of the speakers.** The helper used to write each block straight into the 64 ms ALSA buffer and dropped anything beyond 40 ms per read. It now keeps up to 500 ms in its own queue, starts playing once about 96 ms are queued and tops the device up every few milliseconds, so the jitter of the app's timer and of the service hop is absorbed instead of causing underruns.
- **Rate control as in RetroArch.** The game's clock (the app) and the car's audio clock never run at exactly the same speed, so the queue slowly ran full or empty, which ended in drops or underruns. The helper now resamples by at most ±0.3 % (about 5 cents, inaudible) to keep the queue at its target. A burst that stays above target + 80 ms for half a second is cut back to the target, smoothly.
- **Pause keeps the sound route.** Pause, the game menu, loading a save slot or another GameStation page released the BMW route at once (the radio came back) and resuming had to connect it again. The route and stream now stay for 10 s and the sound is back at once; after that, or when GameStation leaves the screen, the game ends or the car moves off, the route goes as before.
- **Cleaner conversion to 48 kHz.** The core's sound (32–44 kHz) is converted with cubic instead of linear interpolation: a 10 kHz tone from a 32 kHz core loses 1.2 dB instead of 2.6 dB, with fewer mirror tones, and the conversion is a little faster than before.
- **Retro Cores detection fixed.** 0.17.0 read the worker's version from a `component.json` next to it, which the Store does not install, so frames without a picture and native Master System / Game Gear stayed off on the car. The worker now reports what it can do itself (`--capabilities`, Retro Cores 0.6.1).
- **Diagnostics → Audio diagnostics** shows the helper's queue, target, rate correction and state (**Elastic queue**) and the gaps it bridged (**Gaps bridged**).
- Not yet measured in a car: SmartX's own latency on top of the 96 ms.

## New in 0.17.0: emulator engine overhauled, no more slow motion

GameStation 0.17.0 requires **GameStation Retro Cores 0.6.0**. The emulator cores themselves are unchanged; the parts around them were the bottleneck.

- **Catch-up instead of slow motion.** A native game used to lose time for good whenever a frame came back later than one frame period (a busy moment, a hiccup in the app): the game then ran slower and its sound ran dry. Now late frames are caught up at once, and up to three of them in a row run **without a picture** (the core still produces their sound), so the game keeps its speed and the sound stays continuous. Only a stall of more than six frames restarts the clock. Diagnostics shows the count in **Frame pacing**, and the log has a line every half minute of play.
- **Faster picture conversion, on its own thread.** The helper enlarges and converts every frame for the renderer. That took 57–87 % of the helper's time per frame (per-pixel divisions). It now uses tables (3–12× faster, identical picture) and runs on a second thread while the core already emulates the next frame. On the PC a Game Boy frame now takes 0.16 ms instead of 0.74 ms, SNES 0.6–0.75 ms instead of 1.7 ms, Mega Drive 0.8 ms instead of 1.6 ms.
- **Pure red and pure blue are right again.** In the direct video picture a pure red (255, 0, 0) or pure blue (0, 0, 255) pixel overflowed in the colour conversion and showed as green.
- **Master System and Game Gear native.** Both now run on **BlastEm** (x86-64) with direct video instead of the much slower JavaScript core jsmoo; the picture is cropped to the visible 256 × 192 (Master System) and 160 × 144 (Game Gear). Buttons 1/2 and the Game Gear's Start work as before; the Master System's console **Pause** is not available on the native core. jsmoo stays the fallback.
- **More NES games native.** FCEUmm now runs every NES cartridge without a battery, whatever its mapper (UxROM, CNROM, AxROM, MMC2, MMC5, …), and NES 2.0 headers; before, only NROM, MMC1 and MMC3 did, and everything else fell back to the slower nes-js. Cartridges with a battery stay on NROM, MMC1 and MMC3 so that the save file is the same for both cores. If the native core refuses a cartridge, GameStation still switches to nes-js by itself.
- Not yet measured in a car: the frame rate on the MGU's CPU. Please send the log line `pacing: …` if a game still feels slow.

## New in 0.16.5: car sound connects first, box art downloads on Node 8

- **Car speakers:** with 0.16.3 the helper started, but every attempt ended with `audio: ALSA endpoint: probe timed out` (G20 log, issue #25) and the route was never connected. GameStation checked the SmartX port `CarLifeMedia_CF_48_STEREO` *before* asking AudioManager to connect CarLifeMedia, and that port does not answer until the source is connected. Now, as Moonride does it, the source is connected first and the port is checked afterwards; if the check fails, GameStation disconnects its own route again and marks CarLifeMedia unavailable. A dedicated `GameStationMedia` endpoint is still checked before routing. Probe and open may take up to 5 s / 6 s (was 1.8 s / 2 s), and the log records how long the ALSA open took (`audio: ALSA device opened in … ms`).
- **Box art download:** on the car it always failed with `covers offline: "listener" argument must be a function`. GameStation called `https.get(url, options, callback)`, which exists only from Node 10.9; Node 8 on the MGU now gets the `https.get(options, callback)` form.
- Not yet confirmed in a car: whether CarLifeMedia plays once connected. If not, the log now shows the exact step.

## New in 0.16.3: sound on the car speakers really plays

The car-speaker sound of 0.14.0 never started on the car: the native helpers were linked for `/lib64/ld-linux-x86-64.so.2`, but the MGU has its loader only at `/lib/ld-linux-x86-64.so.2`. The audio service ran, yet every start of the PCM helper failed with `spawn …/mgu-gamestation-audio ENOENT` (in the log as `audio: ALSA endpoint: spawn … ENOENT`). The same applied to the native emulator worker, so GameStation used its JavaScript cores where it has them. GameStation 0.16.3 requires the fixed Store tools **GameStation PCM Output 0.3.1** and **GameStation Retro Cores 0.5.1**; the app itself is unchanged apart from that.

## New in 0.16.2

Console photos use the same pixmap path as the emulator picture. A renderer with pixmap support can draw them without PNG decoding support. The last-played card shows the console photo when its game cover is unavailable. Downloaded or uploaded game covers still require renderer PNG support.

## New in 0.16.1: all console pictures

0.15.0 shipped with three photos; 0.16.1 adds the rest: every console now has its picture except CHIP-8 (no hardware) and Atari 7800 (no photo under a public-domain licence), which keep their plain cards.

## New in 0.15.0: console pictures and your own order

- Each card on the **Games** overview now shows the console itself: a cut-out photo on the card's colour, no background. The pictures are bundled (no download), sent to the renderer once like box art, and drawn by the renderer; CHIP-8, which has no hardware, keeps its plain card. Box art of the last games is now drawn small next to the count.
- **Arrange** (footer of the overview) puts the cards in any order: tap a console, then move it with **Earlier** / **Later** (also with the iDrive knob); the number on each card is its place. **Next** / **Previous** turn the page while arranging, **Reset** goes back to the default order (consoles with games first), **Done** leaves. The order is kept in the app's data folder (`console-order.json`) and survives updates; consoles added later go to the end.
- In 0.15.0, playing was parked-only.
- Photos: Evan-Amos, public domain or CC0, via Wikimedia Commons (see `NOTICE` and the credits in `console_art.js`).

## New in 0.14.0: game sound on the car speakers

**Game Audio Output → Auto** now plays the game sound through the car's own speakers, the way Moonride (JustAnotherPU's game streaming app) does for its live PC sound: stock BMW firmware has no `GameStationMedia` source, but it has Baidu CarLife's source **CarLifeMedia** (ID 287), which is unused outside China and normally reported unavailable. While a game plays, GameStation marks it available on AudioManager's routing side (`RoutingControlObserver.hookSourceAvailablityStatusChange`, without which a connect stays `CS_CONNECTING`), connects it to `MediaSink_Front` and plays live 48 kHz stereo into `plug:smartx:CarLifeMedia_CF_48_STEREO`. On pause, focus loss, moving off, game switch or exit it disconnects only its own connection and marks the source unavailable again. A `CarLifeMedia` connection left behind by a crash or power-off is cleared on the next start.

- Like any media source, the game takes the speakers over from radio, USB or CarPlay music while it plays (CarPlay stays connected; navigation prompts, calls and warnings keep their own channels). If the driver switches to another source during a game, GameStation does **not** take the speakers back on its own: pause and resume the game for that.
- Writing to SmartX needs group `mgu_alsa`, which the app's user does not have. The Store tool **GameStation PCM Output 0.3.0** (`mgu-gamestation-audio`) therefore now runs a small service (user `nobody`, groups `mgu_alsa` and the app group; Unix socket 0660 in `/run/mgu-gamestation-audio/`) that plays the app's PCM with the existing helper. The helper still refuses every other CarLife, CarPlay, phone, navigation or warning endpoint; only `CarLifeMedia_CF_48_STEREO` was added. Install the update from the Store (it comes as a dependency); without the service the app falls back to its own child process.
- A dedicated `GameStationMedia` source, where an integrator provides one, is still used first.
- **Paired phone only** keeps the 0.13.0 phone sound (Sound button on the phone page); Auto no longer sends sound to a phone.
- **Diagnostics → Audio diagnostics** shows the BMW source, its endpoint and whether the audio service runs.
- Not yet confirmed in a car with GameStation: Moonride measured `CS_CONNECTED` in under a second and real-time reads of the port; GameStation uses the same source, sink and endpoint.

## New in 0.13.0: game sound on the phone, absolute fullscreen

**Game sound through a paired phone.** In the G21 the head unit offers no `GameStationMedia` source (only the integrator could add one), so **Auto** found no BMW route and stayed silent on stock firmware. The phone page now has a **Sound** button in its header: tap it once and the car streams the game sound (24 kHz stereo, about 0.1 s behind) over the controller connection; the phone plays it, and through the car's speakers when the phone is connected by Bluetooth or CarPlay. **Game Audio Output → Auto** uses a phone with Sound on and falls back to the dedicated BMW route otherwise; **Paired phone only** never touches the BMW AudioManager. **Game Volume** applies; the phone's own volume and the car's volume control work as usual. In iDrive mode, scan the P1 code once just for the sound. On an iPhone the ring/silent switch must be on ring. **Controllers** shows a *Game sound* row and **Diagnostics → Audio diagnostics** a *Phone sound* row (frames sent, dropped).

**Absolute fullscreen.** **Settings → Game Display Mode → Absolute** shows the running game alone on the whole 1920 × 720 screen: no app header or tabs, no BMW status corner, no back/home column. Tap anywhere (or press the iDrive knob where the kit holds it) to open the game menu; the header comes back while the menu, a pause or a safety hold is shown, and BMW BACK/MENU keys still work. On a Nintendo DS the picture stays the stylus, so use the phone's **Game Menu** or BMW BACK. Without the native full-screen renderer Absolute behaves like Fullscreen. The kit gained `ctx.bare(on)` for this (`kit/runtime/display.js`).

**Fullscreen button on the Playing page.** After **Exit fullscreen** the Standard view now has a **Fullscreen** button that returns to the configured mode (Fullscreen if Settings say Standard), without going through Settings.

## New in 0.12.0: console overview, emulators only

**Games** now opens on a console overview like a console shelf: on the left the game to go back to (running or paused, or the last one played) with its box art and **Back to game** / **Continue**; on the right a coloured card per console with a short description, the number of games and up to three covers, consoles with games first (ten per page, **Previous** / **Next**). The running console is marked **PLAYING**. A card opens that console's games; **Consoles** (top left) or the **Games** tab return to the overview. The built-in Pong and Mineworks Tycoon are removed: GameStation is emulators only. Old Mineworks progress files stay in the app's data folder but are no longer used.

## New in 0.11.0: Nintendo 64, native SNES / Game Boy / Mega Drive, cluster and HUD

**Nintendo 64** (`.z64`, `.n64`, `.v64`, ParaLLEl N64 df52ac4). The head unit has no GPU the core could use, so it runs the threaded **Angrylion software RDP** with Mupen64Plus's x86-64 dynarec; known Nintendo microcodes go through the high-level RSP, others through the cycle-level one. Upload from the phone like a DS cartridge (streamed to disk, up to 64 MiB, header checked in all three byte orders); the helper maps it read-only. Saves (EEPROM, SRAM, FlashRAM and Controller Paks, 290 KiB) are kept per game like other battery saves. Controls: the D-pad keys or a controller's **left stick (analog)** are the control stick, A/B, Start, L, R, **L2 = Z**, and the **second pad / right stick are the C buttons**. On an Xbox or PlayStation controller: bottom = A, left = B, right/top = C down/C up, LT = Z, LB/RB = L/R. Software N64 is the heaviest core in GameStation: expect full speed in lighter games and less in demanding 3D games; check **Diagnostics → Emulated FPS**.

**Native SNES, Game Boy / Color and Mega Drive.** With Retro Cores 0.5.0 installed these consoles run on native cores with direct video: **Supafaust** (Mednafen snes_faust, threaded PPU, SuperFX/SA-1/Cx4/DSP chips), **Gambatte** (Game Boy and full Game Boy Color) and **BlastEm** (x86-64 JIT, six-button pads). The JavaScript cores stay as the fallback when the tool is missing or a native core does not start. A battery save is only handed to the native core when its size matches.

**Cluster and HUD.** **Settings → Also show game on**: Instrument cluster, Head-up display or both. The running game is mirrored as a cluster-render video layer (cluster 15, HUD 10 pictures a second, aspect ratio kept, at most 640 × 480), only while the game runs parked; pausing, the Game Menu or driving off removes it at once and the stock cluster/HUD come back. It needs the `cluster-render` service (installed with Waze on Cluster, Custom Cluster or Cluster Lyrics). Diagnostics shows the state of each output.

## New in 0.10.0: box art

The library shows games as tiles with their box art (three per row, two rows per page). Covers come from the
[libretro-thumbnails](https://github.com/libretro-thumbnails) project, which names them after No-Intro / Redump titles:

- **Car online** (Store → Settings → Wi-Fi): the covers of the games on screen download in the background. The exact file name is tried first, then the repository's index (cached for 30 days) is searched for the same title, preferring the same region and skipping betas and demos. A miss is retried after a week; no network pauses downloads for five minutes. **Settings → Box art → Only covers sent from a phone** turns this off.
- **From the phone** (car offline is fine; the phone uses its own mobile data): Games panel → **Get covers** finds and sends every missing cover, scaled to 512 px. **Cover** on a game sends your own picture from the photo library.

Covers are stored as PNG in `data/covers/<console>/` and deleted with their game. The renderer decodes them itself (X_PNG, mgu-render caps 512), at most 256 px a side, in 40 picture slots reused oldest first, and gets them again after a reconnect. Without that capability the tiles show the console tag as before.

## New in 0.9.1: Xbox and PlayStation controllers

Pair the controller with your **phone** over Bluetooth (iPhone: Settings → Bluetooth; Android: Bluetooth settings), open the GameStation controller page as usual and press any button on the controller once. A 🎮 appears in the page header and the controller drives that phone's player slot. Two phones with one controller each give two players. The page reads the browser's Gamepad API in the standard layout, so Xbox, PlayStation (DualShock 4, DualSense) and Switch Pro controllers work the same way.

Face buttons go by position: bottom/right are B/A on Nintendo systems, Cross/Circle on PlayStation (with Square/Triangle as the other two), and left/bottom/right are A/B/C on Mega Drive. LB/RB (L1/R1) are L/R, the triggers L2/R2, View/Share is Select, Menu/Options is Start. The left stick and the D-pad steer, the right stick is the second D-pad (Virtual Boy, WonderSwan), and the Xbox/PS button opens the Game Menu. Keep the phone screen on: a locked phone pauses the page.

Pairing a controller with the head unit itself is not supported: the BMW Bluetooth stack offers phone and audio profiles, not game controllers. Firefox only exposes controllers on HTTPS pages, so use Safari or Chrome.

## New in 0.9.0: Nintendo DS and direct video

**Direct video.** Native cores no longer send their pictures through the app. Earlier versions copied every RGBA frame from the helper through a pipe into Node, into a renderer socket message, and paced it by the app's 30 Hz loop (Auto backed off to 20 FPS). On the head unit games stalled at about 10 FPS. Now the helper writes each frame straight into a `/dev/shm/mgu-video-gs-*` ring in mgu-render's video format (protocol 4, I420, three slots). The renderer checks for a new frame every 5 ms and redraws the game by itself. The app registers the file once (and again every 2 s, which survives a renderer reconnect) and draws op 19 where the picture goes. Before conversion the picture is enlarged by a whole number (GBA ×4 = 960 × 640, NES ×3, DS side by side ×3 = 1536 × 576), so the renderer's linear filter keeps pixels sharp. **Settings → Direct video** turns it off (frames through the app as in 0.8). It needs a renderer that offers video frames (X_READY caps 16); without it the old pixel path is used. The emulator FPS in Diagnostics is now also the picture rate.

**Nintendo DS** (`.nds`, melonDS with the x86-64 JIT, threaded software renderer, FreeBIOS and direct boot). Upload from the phone like a PlayStation disc: the file streams to disk (up to 512 MiB, header CRC checked) and the helper maps it read-only instead of copying it. Both screens show side by side by default (**Settings → Nintendo DS screens**: Side by side / Stacked). Touch the bottom screen on the BMW display: touches on the game picture are the stylus and do not open the Game Menu; use the Game Menu target. Buttons A/B/X/Y/L/R/Start/Select come from the iDrive or a phone. The core writes cartridge saves itself to `data/saves/nds/<game>.sav`; quitting gives it two seconds to finish writing. Optional `bios7.bin`, `bios9.bin` and `firmware.bin` in `data/bios/nds` are used instead of FreeBIOS. No phone stylus yet.

PC results (x86-64 host, not the MGU): the DS core runs an original test program at 2.3 ms per frame including conversion; GBA direct video passes the retro test. DS speed on the MGU's CPU, 3D games and audio are not yet tested in the car.

## Compatibility

The PC column records synthetic-program tests with the host build of MGU Store's renderer and Mesa offscreen rendering. BMW installation, gameplay, controls, performance and speaker output are pending for 0.8.0 on every system. PC smoke tests cover engine and picture transport, with controller and storage assertions where noted in the test files. They do not certify an entire commercial ROM library.

| System | Core and formats | Video | Emulator PCM | Controllers | Storage | PC picture test | BMW test |
|---|---|---|---|---|---|---|---|
| NES | FCEUmm or nes-js, `.nes` | 256 × 240 | Stereo native / mono JS | 2 | Cartridge battery RAM | RGBA replay | Pending |
| SNES | Supafaust (native) or jssnes, `.sfc`, `.smc` | 256 × 224 native / 512 × 208 JS | Stereo, 32 kHz | 2 | Cartridge battery RAM | Original test program / RGBA replay | Pending |
| Game Boy / Color | Gambatte (native) or serverboy.js, `.gb`, `.gbc` | 160 × 144 | Stereo | 1 | Cartridge battery RAM | Original test program / RGBA replay | Pending |
| CHIP-8 / Super-CHIP | GameStation interpreter, `.ch8`, `.sc8` | 64 × 32 / 128 × 64 | Mono sound timer, 48 kHz | 1, 16-key phone keypad | 3 full-state slots | RGBA replay | Pending |
| Master System | BlastEm (native) or jsmoo, `.sms` | 256 × 192 | Stereo native / PSG mono JS | 2, buttons 1/2 (console Pause only on jsmoo) | — | Original test program / RGBA replay | Pending |
| Game Gear | BlastEm (native) or jsmoo, `.gg` | 160 × 144 | PSG stereo | 1, buttons 1/2 and Start | — | Original test program / RGBA replay | Pending |
| Mega Drive / Genesis | BlastEm (native) or mdcore WebAssembly, `.md`, `.gen` | 256 or 320 pixels wide | Stereo, rate from core | 2, three-button pads (A/B/C) | Header-declared SRAM | Original test program / RGBA replay | Pending |
| Game Boy Advance | gpSP, `.gba` | 240 × 160 | Stereo | 1, L/R | Cartridge save RAM | RGBA replay | Pending |
| Atari 2600 | Stella 2014, `.a26` | TIA video | Stereo PCM transport | 2 joystick ports | — | RGBA replay | Pending |
| Atari 7800 | ProSystem, `.a78` with header | MARIA video | Stereo PCM transport | 2 joystick ports | — | RGBA replay | Pending |
| PC Engine / TurboGrafx-16 | Beetle PCE Fast, `.pce` HuCard | VDC video | Stereo | 2 | Backup RAM | RGBA replay | Pending |
| Virtual Boy | Beetle VB, `.vb` | 2D display | Stereo | 1, two phone D-pads | Cartridge SRAM where supported | RGBA replay | Pending |
| WonderSwan / Color | Beetle WonderSwan, `.ws`, `.wsc` | Landscape or portrait | Stereo | 1, two phone D-pads | Cartridge SRAM/EEPROM where supported | RGBA replay | Pending |
| Neo Geo Pocket / Color | Beetle NGP, `.ngp`, `.ngc` | 160 × 152 | Stereo | 1, Option | Flash persistence open | RGBA replay | Pending |
| PlayStation | PCSX ReARMed, single-disc `.chd` (v5) or `.iso` | Software GPU | Stereo | 2 digital pads | One 128 KiB memory card per image | Original ISO / RGBA replay | Pending |
| Nintendo DS | melonDS (JIT), `.nds` | Two screens, side by side or stacked | Stereo, 32 kHz | 1, touch on the BMW screen | Core-written `.sav` | Original test program / direct video | Pending |
| Nintendo 64 | ParaLLEl N64 (Angrylion software RDP), `.z64`, `.n64`, `.v64` | VI output, e.g. 320 × 237 | Stereo | 2, analog stick from a controller or the D-pad, C buttons on the second pad | EEPROM / SRAM / FlashRAM / Controller Pak | Original test program / direct video | Pending |

The Sega 8-bit path uses NTSC, direct cartridge boot and the standard Sega mapper. PAL timing, alternate mappers, FM sound, link cable and Sega 8-bit battery RAM are outside this implementation. Super-CHIP is selected by the `.sc8` suffix. CHIP-8 interpreter quirks vary across ROMs. The tests exercise selected opcodes, graphics and timers. Mega Drive emulation inherits the compatibility limits of mdcore 0.1.0 and exposes three-button controllers. Generic `.bin`, `.smd` and firmware dumps are outside the ROM registry.

## Installation and controls

1. In MGU Store install or update **Renderer** to **mgu-render 0.6.25** and restart the head unit so the running daemon advertises native `pixmaps`. Then install or update **GameStation Retro Cores 0.4.0**, **GameStation PCM Output 0.2.0** and **MGU GameStation 0.9.0**. The catalog also declares `mgu-inputgate`, **GameStation Phone Port** and **GameStation PCM Output**. If another renderer is present, use Diagnostics to check the selected protocol and capability. A renderer provider accepted by the Store can still lack native pixmaps. [Renderer release](https://github.com/robertnisipeanu/mgu-store/tree/mgu-render%400.6.25/native/mgu-render)
2. Open the app while parked. **Games** opens on the console overview; a console card opens its games with refresh, delete and Continue. **Playing** offers Pause, Resume and Quit. Settings provide fit-to-stage and integer scaling in renderer coordinates.
3. Open **Controllers** and choose iDrive alone, one phone, two phones, or iDrive P1 plus phone P2. One-player systems use P1. Pair each phone using its own QR code over BMW Wi-Fi. The app prefers the IPv4 address of `wlan_bridge` and can discover a unique BMW hotspot address. If no such address is visible to OAP, it reports that in Controllers. The firewall helper keeps the port scoped to its existing BMW interface.
4. Open **Games** on a paired phone to upload, list, replace or delete games. Uploads run one at a time. Cartridge uploads expire after 60 seconds and are capped at 32 MiB for GBA and 8 MiB for the other cartridge systems. PlayStation disc uploads stream to disk, expire after 15 minutes and are capped at 800 MiB per image. The server checks the file header or size before publishing it.
5. Open **Diagnostics** for frame time, memory, FPS, connectivity, renderer setting, storage and audio status. Use Older and Newer to browse the bounded log. The newest page follows new events. Copy or download the text from the paired phone's Games panel.

Virtual Boy and WonderSwan show their second directional pad on the phone. The phone page selects the active console's controls and reconnects automatically. Input expires after 1.6 seconds of silence. The slot becomes available after 2.5 seconds. The iDrive game control maps tilt to directions, press to A, double press to Start, and long press to Select where applicable. Clockwise and counterclockwise steps are configurable in Settings. Choose one of two CHIP-8 iDrive presets or use all sixteen keys on the phone.

For PlayStation, use a phone for the full digital pad, including L2 and R2. Use a Mode 2 CHD v5 from your own disc for games with multiple tracks, or a 2048-byte-sector ISO for a single data track. The core uses its built-in HLE BIOS. Game compatibility, JIT permissions and sustained performance still need verification on an MGU.

## Safety and storage

A game requires a valid Vehicle2 speed reading at or below 0.5 km/h from the last five seconds, plus a visible and focused game screen. An invalid signal immediately invalidates the previous reading. Loss of the gate stops audio, clears controls and writes in-game saves when available. The App Settings overlay and other pages hold the session. JavaScript and Wasm sessions cap catch-up at two frames. Native sessions send one request at a time and discard in-flight output after focus or speed loss. Sessions pause on errors and sustained overload. The original save directories and Continue data stay in place.

Deleting a ROM preserves `data/saves/<system>/<file>.sav` and all save states. A later import under the same name can find the same battery file. Save states are currently available for CHIP-8 and Super-CHIP from **Diagnostics**. Each slot is tied to the ROM SHA-256 and has a checksum and format version. Loading returns the game to a paused state. Files are written atomically in the application data directory. Only used console folders are created.

## Game audio

0.7.0 defaulted to audio off. With audio enabled, it still needed `audio-device.txt` and an external route already in place. An absent device file kept the PCM process closed. The cause on any specific head unit requires its runtime diagnostics.

**Game Audio Output → Auto** plays through the car speakers: the dedicated **GameStationMedia** profile described below where it exists, otherwise **CarLifeMedia** as described under 0.14.0. **Paired phone only** sends the sound to a paired phone that has **Sound** on (see 0.13.0). **Game Audio Enabled** defaults on for fresh settings. Existing settings, including an explicit mute and Game Volume, are preserved. **Previously configured PCM** reuses an existing dedicated `audio-device.txt` endpoint with operator-supplied routing. **Off** closes the output. Initial game volume is 30%. The vehicle's normal volume control remains available. The speaker test is under **Diagnostics → Audio diagnostics → Test Speaker**, or open Audio Diagnostics from Settings. The test sends a low-level reference tone for up to 0.8 seconds after routing and ALSA negotiation. Setup and test time together are bounded to nine seconds. It can be stopped and does not save a new volume.

Auto requires all of the following on the head unit:

- An integrator-provisioned, GameStation-exclusive AudioManager source named `GameStationMedia`. Its paired playback endpoint is `smartx:GameStationMedia_CF_48_STEREO`. This profile is **unconfirmed on stock BMW firmware** and the app does not provision it.
- One available `MediaSink_Front`, with the IDs and availability discovered through CommandControl instance 1. Both the source and front sink must be free.
- A successful nonblocking ALSA probe and an acknowledged new connection that subsequently reports `CS_CONNECTED`. Playback is then gated on the PCM helper's format acknowledgement.

The app requests `getListMainSources`, `getListMainSinks`, `getListMainConnections`, `connect` and `disconnect`. An already occupied or ambiguous route stops setup. On focus loss, loss of a current standstill reading, game switch or exit, the PCM helper drops queued audio and the app releases its confirmed connection by matching the connection, source and sink IDs. A pause, the game menu or another GameStation page first holds the connection for up to 10 s (the helper plays silence meanwhile). A connect whose result is unknown blocks further connects until restart. IDs from a previous process do not establish ownership, so startup leaves those routes alone. Audio errors keep the game playable. Transient failures have bounded retries. No RoutingControlObserver writes, OEM source availability changes, shared CarLife/CarPlay/Android Auto paths or BMW MediaPlayer file loop are involved.

Core PCM is converted to 48 kHz stereo S16_LE with gain and clipping protection. Mono is mirrored to both channels. The resampler retains its phase across blocks and discards history when the stream stops or stalls. PCM follows emulated time and the image output limit only affects video. NES, Sega and Game Boy skip output work when muted, and native cores can skip conversion of their PCM replies. The helper negotiates a 64 ms target and drops late blocks, bounds the ALSA queue, and retries the current block once on a recoverable underrun. Audio Diagnostics distinguishes generated samples, ALSA open, AudioManager route status, queued frames and frames accepted by ALSA. Audible output is a manual test.

In the x86-64 Node.js 8.17 smoke test, the ALSA `null` plugin negotiated a 64 ms buffer and a 16 ms period at 48 kHz stereo. It accepted 18,400 PCM frames of the generated test sequence in one run. A host microbenchmark for 32 kHz stereo conversion (12,000 blocks in each of three runs per version) had a median of 0.0153 ms per block in 0.7.0 and 0.0145 ms in 0.8.0. These measurements cover PCM handling and buffer negotiation. Acoustic latency and SmartX buffer behavior on the BMW remain open.

### BMW audio references

| Reference | Observed behavior and decision |
|---|---|
| [RideTube](https://github.com/JustAnotherPU/ridetube/blob/eb0973bd8f6a3b90b52af4710b093e6afb1ca384/native/jap-ridetube-d/ytd.js) | Loads BMW SOME/IP service descriptions, initialises CommandControl and MediaPlayer proxies, waits for availability, connects source 1046 to sink 1024 and plays complete files. It watches player state, position and errors, retries startup, issues STOP before disconnect and sweeps its configured source on startup or uncertain release. GameStation uses bounded setup and confirmed ownership, leaving source-wide sweeping and fixed IDs out of the PCM path. |
| [Moonride PCM](https://github.com/JustAnotherPU/moonride/blob/1a8e89f99ca17a95ff428b8959dcf379077143db/native/mgu-moonlight/src/audio.cpp) and [routing](https://github.com/JustAnotherPU/moonride/blob/1a8e89f99ca17a95ff428b8959dcf379077143db/apps/jap_moonride/main.js) | Streams through `plug:smartx:CarLifeMedia_CF_48_STEREO`, measures delay and recovers ALSA underruns. Its regional workaround advertises CarLifeMedia as available through RoutingControlObserver. The PCM worker is a useful model and the CarLife source remains reserved for its current owner. |
| [MGU Media Client](https://github.com/leschi/mgu-media-client/blob/4cfaa8dfa7193c39e268d2a45fd4357bf796fc00/apps/media/oapmedia.js) | Discovers OAPGenericMedia and the front sink by name, and uses BMW MediaPlayer. This establishes a file-player route on its tested system. |
| [BMW AirPlay](https://github.com/pllanaio/bmw-airplay/blob/4604be3b62909201d39de30c23bcba3081887b7b/apps/pllana_airplay/audio_route.js) | Uses a specific combined eight-channel SmartX endpoint and conditionally restores a previous route. That shared output and its channel profile are outside the GameStation PCM contract. |
| [Audio Diagnostics](../mgu_audio_diagnostics/README.md), [Equalizer](../equalizer/README.md), [Video Hub](../mgu_video_hub/README.md) | Provide read-only SmartX/ALSA evidence, an AudioManager ownership example for BMW MediaPlayer file playback, and a bounded media-child pattern. GameStation retains its own unprivileged native PCM worker. |

References were reviewed at the linked commits. RideTube, Moonride and BMW AirPlay carry GPLv3 licence texts and MGU Media Client uses MIT. GameStation's implementation uses its own source and the existing repository helpers.

## Game display modes

**Standard** keeps the two game panels and offers a **Fullscreen** button. **Absolute** puts the running game alone on the whole screen (see 0.13.0). **Fullscreen** fills the app's content area, with a small Game Menu target. **Immersive** suppresses app navigation tabs and uses any additional vertical content area offered by native Full layout. BMW's status, back/home controls, Settings access, and the BMW app bar stay available. On a layout without this native capability, Immersive uses the regular full content area. There is no second renderer or additional pixel copy when changing mode.

**Game Scaling** offers Aspect Ratio, Integer Scaling, Fill / Crop (centred clipping) and Stretch (distorted aspect). Use **Start games in fullscreen** to apply the selected mode on launch. Changing display mode in Settings or leaving fullscreen from Game Menu preserves the current session and saves.

Open the menu by tapping the game area in native Full layout, using its **Game Menu** target, using the BMW **Game menu** app action or pressing **Game Menu** on a paired controller. The menu holds emulation and hands iDrive back to the app UI. Resume or close the menu to continue. An iDrive player holding gameplay controls can use BMW Back/Menu and re-enter the app. GameStation preserves every existing gameplay button mapping. Safety and error holds keep exit controls available.

## GPU video and performance

GameStation 0.6.0 selected the native protocol for its UI. Its client skipped pixel upload in that dialect and sent op 18 using the upstream field order. The native renderer therefore had neither a texture nor the right coordinates and ID. In the repair, one app connection owns chrome, input and the game texture. `X_READY` advertises pixmaps, `X_PIXMAP` defines the nearest-filtered texture, `X_PIXELS` uploads complete top-down RGBA updates, and native op 18 references the same ID. Game frames are opaque. The diagnostic pattern exercises premultiplication for transparent pixels. Quitting drops the texture and the app's staged pixels. Reconnection recreates resources when needed.

| Transport | Compatibility and trade-offs |
|---|---|
| Native pixmaps (used) | Supported by the existing MGU Store renderer. One reusable texture per picture, no color conversion for opaque frames, one bulk copy into the socket message. NES RGBA payload is about 7.0 MiB/s at 30 FPS and 14.1 MiB/s at 60 FPS. Renderer and head-unit throughput still need measurement. Other apps keep their own connections and resources. |
| Video Hub shared memory | The renderer supports I420 and, with its capability, NV12. This path would use smaller frame slots but needs RGB-to-YUV conversion, chroma subsampling, a ring and slot lifecycle. Its 15 FPS application pacing is independent of the renderer's protocol. There is no RGBA or positive per-slot presentation acknowledgement in this video protocol. |
| Separate renderer connection | An upstream connection can transport opaque RGBA but lacks the native UI and foreground contract. A second surface would need independent coordination of placement, chrome, input, focus and reconnect, with additional renderer resources. |

**Settings → Video FPS Limit** offers Auto, 60, 30 and 20 FPS. Auto stages up to 30 FPS and backs off toward 20 when the core exceeds its frame budget or the socket backs up. The setting limits image updates. The emulation clock and PCM use the core's timing. During load, the newest complete image takes precedence. Diagnostics reports effective emulation speed separately and pauses on sustained slow frames after a warm-up. Renderer capability, connection and image errors have separate messages.

NES cartridges without a battery (any mapper, iNES or NES 2.0) and battery cartridges on NROM, MMC1 or MMC3 without a trainer use native FCEUmm on Linux x86-64. Other battery boards, missing helpers and failed native startup use nes-js. The native helper verifies the expected save length before the first frame. A renderer change does not change the library, existing SRAM paths or CHIP-8 state slots.

Host measurements on one synthetic NES cartridge after warmup, without display or ALSA:

| Path | Mean time per frame | Measurement |
|---|---:|---|
| 0.6.0 nes-js / Node 8.17 | 8.12 ms | 360 frames, PCM extraction |
| 0.7.0 nes-js / Node 8.17 | 8.13 ms with PCM, 7.91 ms muted | 360 frames each |
| 0.7.0 x86-64 FCEUmm helper | 0.39 ms | 1,200 frame requests, full RGBA and PCM replies read via pipes, helper RSS 6.4 MiB |

A Node 8.17 sampling profile of the JS path attributed approximately 69% to the PPU (including pixel work), 19% to the CPU (including mapper and memory operations), 6% to the APU, 6% to tick or inlined work, and less than 1% to GC. The profile combined pixel writes with the PPU. Renderer enqueue time is measured separately at runtime. These results do not predict performance on the BMW or measure end-to-end latency there. In a 20-second Node 8.17 host soak with the native helper and a mock transport sink, the helper completed 1,200 frames and the client queued 600 images. App RSS sampled every 150 frames ranged from 38 to 71 MiB and ended at 57 MiB. Long-duration memory and display performance on the MGU are pending.

## Further platform investigations

- **Mega Drive**. The published mdcore v0.1.0 Wasm runs headlessly under modern Node but fails to decode under Node.js 8.17. The bundled MIT C source is built for the original WebAssembly feature set with Zig 0.14.1. That binary runs in Node 8 with no imports or browser APIs. It uses a 16 MiB linear memory and exports framebuffer, PCM, pad and SRAM functions. A separate x86-64 native probe also ran 600 synthetic frames with scripted input and video/PCM output. No second service is needed for the checked Node 8 path. [mdcore v0.1.0](https://github.com/andrewnakas/mdcore/tree/v0.1.0)
- **Nintendo 64 with a GPU renderer.** 0.11.0 runs N64 in software. GLideN64 or paraLLEl-RDP would need an EGL/GLES (or Vulkan) context in the helper; whether the MGU grants one to a Store tool is open.
- **Nintendo DS.** A phone stylus is still missing; head-unit timing of 3D games is open.
- **PlayStation 2, PSP, GameCube and Wii.** PCSX2, PPSSPP and Dolphin are separate native emulator projects. Rendering backends, architecture requirements, storage and sustained performance would need testing on the target. Wii also needs controller mapping for pointer or motion input. The GameStation renderer receives software frames from its cores.
- **SG-1000 and other cartridge platforms.** Future candidates can use the same native frontend after a compatible core and license review. [EmulatorJS core mapping](https://github.com/EmulatorJS/EmulatorJS/blob/5a65bde/data/src/consts.js)

## Source and local verification

GameStation uses GPL-2.0. See [NOTICE](NOTICE) and the accompanying licenses for MIT and GPL components. Contact points between the app and cores live in `core_registry.js` and `session.js`. Cores are lazy-loaded. Each session consumes the latest RGBA picture and the completed PCM block, and enables storage operations only for available capabilities. The native libraries, build recipe and exact sources are documented with the Store tool. [Native core sources](../../native/gamestation-retro/README.md) jsSMS was reviewed as a reference candidate and its GPL-3.0 implementation was excluded. No commercial game code or BIOS archives are included.

```sh
node tests/gamestation.test.js
node tests/gamestation_app.test.js
node tests/gamestation_net.test.js
GAMESTATION_NATIVE_AUDIO=1 node tests/gamestation_audio.test.js
node tests/gamestation_audio_helper.test.js
node tests/gamestation_retro.test.js
python3 tools/build_store_app.py mgu_gamestation
```

The PC suite covers original programs, core adapters, saves, UI targets, fresh-speed/focus gates, the phone firewall contract and PCM conversion. For renderer replay set `MGU_RENDER_REPLAY` to a host build of MGU Store Renderer 0.6.25 and run `node tests/gamestation_gpu.test.js`. Include PlayStation by generating an original test ISO with `python3 tests/gamestation_ps1_fixture.py /tmp/gamestation-test.iso` (requires `pycdlib`) and setting `MGU_PS1_TEST_ISO` to that absolute path. The app package build requires BMW's `oap-sdk/index.js` and `package.json` outside source control.

### BMW acceptance (manual)

1. Install Renderer 0.6.25, restart the head unit, then install PCM Output 0.2.0, Retro Cores 0.3.0 and GameStation 0.8.1. The local Store build still requires the BMW OAP SDK.
2. Confirm a dedicated GameStationMedia mapping from the unit's integrator or collect the Audio Diagnostics log showing what the current firmware exposes. While parked and with the front media sink free, run **Test Speaker**. Verify actual device and BMW connection IDs, compare queued and ALSA-written frames, and manually confirm audible output and the vehicle volume control.
3. Play legal test programs for the systems in the compatibility table. Check mono centring, stereo channel placement, pitch and sync at 20, 30 and 60 FPS output, and compare underruns and delay. Exercise rapid pause/resume, firmware media-source changes, focus loss, loss of valid speed, restart, exited app and unavailable device. Confirm only GameStation's own link disappears and concurrent phone, CarPlay/Android Auto, voice guidance and warning sounds remain available.
4. Compare Standard, Fullscreen and Immersive in both BMW layouts. Test scaling and the menu via touch, the BMW action, iDrive navigation and the paired phone. With the phone disconnected, use BMW Back/Menu and reopen. Verify safety holds, return to Games and unchanged save data. Repeat the Diagnostics GPU-pattern checks and reload Zelda's battery save.
