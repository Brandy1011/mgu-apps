# MGU Video Hub 0.4.9 (experimental)

An independent BMW iDrive 7 / MGU video app in `NamelsMissing/mgu-apps`.
UI language: English. It never writes to vehicle control units.

## What changed in 0.4.9

- **The car-speaker check no longer times out.** Up to 0.4.8 every sound attempt ended with `Car audio: ALSA endpoint: probe timed out` (G31 log with 0.4.7, issue #24 with 0.4.5), the picture played without sound. Measured on an MGU (see Game Station 0.17.2): the SmartX endpoint `CarLifeMedia_CF_48_STEREO` opens and negotiates in about 50 ms, with or without a connected route. But the PCM helper, started by the audio service as `nobody`, stayed alive for another 10 s, because BMW's logging library retries at exit. Video Hub waited for that exit and gave up after 1.8 s (0.4.8: 5 s). The check now succeeds at the helper's status line.
- **0.4.8 was based on a wrong guess** (the port answers only after the connect). The endpoint is checked **before** the route is connected again, so a failing check never takes the speakers from the radio.
- **Releasing the route waits up to 3 s** for AudioManager to confirm the disconnect (was 360 ms).
- Requires **GameStation PCM Output 0.4.1**: the helper ends at once after closing the endpoint.
- The Connection page says plainly that the car speakers are not connected yet and shows the failed step in brackets, e.g. *Car speakers · not connected (ALSA endpoint: …)*. Before, the error text read like the audio source.
- Not yet confirmed in a car: the sound through the connected CarLifeMedia route itself. If it stays silent, the log now gets past the check (`audio.car_connected`).

## What changed in 0.4.8

- **Sound on the car speakers connects.** With 0.4.7 (G31 log) the video played, but every sound attempt ended with `Car audio: ALSA endpoint: probe timed out`. Video Hub checked the SmartX port `CarLifeMedia_CF_48_STEREO` *before* asking AudioManager to connect CarLifeMedia, and that port does not answer until the source is connected. As in Game Station 0.16.5 (and Moonride), the source is now connected first and the port is checked afterwards; if the check fails, Video Hub disconnects its route and marks CarLifeMedia unavailable again before the next retry. The check may take up to 5 s (was 1.8 s).

## What changed in 0.4.7

- **Sound on the car speakers survives a pause.** Pausing stops the audio decoder; the PCM helper (GameStation PCM Output up to 0.3.1) quit after 160 ms without input, and the automatic retry then started a new decoder **during the pause**, so the sound played on while the picture stood still. The retry now waits for Resume and starts the sound where the video is then.
- Requires **GameStation PCM Output 0.4.0**: it plays silence through a pause of up to 30 s instead of quitting, so resuming continues on the same connection, and its elastic queue with rate control absorbs the decoder's jitter (see `native/gamestation-audio/README.md`).

## What changed in 0.4.5

The sound is meant to work always:

- **On out of the box:** *Audio output* now starts at **Car speakers** (was *Off*). A setting you
  chose yourself is kept; *ALSA* without `aplay` still plays on the car speakers.
- **Comes back by itself:** when the car route cannot be connected (speakers not ready yet,
  AudioManager busy) or the connection to the audio service breaks, Video Hub tries again while
  the video plays (after 2, 4, 8 s, then every 15 s) and the sound continues from where the video
  is. The Player shows *trying again* meanwhile. Only a source the driver picked themselves
  (radio, CarPlay) is not taken back automatically: Play / a new video takes the speakers again.
- **YouTube while moving off:** a link still being looked up no longer stops when the car moves;
  it plays on as sound only (or on the central display with *Central display playback while
  driving*).

## What changed in 0.4.4

- **YouTube works on the car again** (checked with the car's log): every lookup failed with
  `CERTIFICATE_VERIFY_FAILED - unable to get local issuer certificate`. The MGU has no public CA
  certificates (only BMW's own in `/etc/ssl/certs`) and the Store's Python brings none, so yt-dlp
  could not check YouTube's HTTPS certificate. The tool **`mgu-video-ytdlp` 1.1.1** brings the
  Mozilla CA bundle (certifi 2026.11.20) and uses it; Video Hub requires 1.1.1, so updating Video
  Hub in the Store installs it. The Player now says what to do instead of yt-dlp's cut-off line.
- **App icon at the HMI's size:** 140 x 140 px like every other app tile (0.4.2's refined icon
  was 256 x 256, so it was drawn too large in the installed-apps list). Same picture, scaled.
- *Central display playback while driving* (0.4.2) is unchanged.

## What changed in 0.4.3

- **Sound only while driving.** New setting *When playback must stop while driving*:
  **Picture off, sound goes on** (default) or *Stop playback* (as before). Whenever the picture
  has to stop because the car moves (with *Central display playback while driving* off) or the
  speed signal is not fresh, the picture's decoder, its frame buffer and the cluster / HUD layers
  are gone at once; with an audio output on, the sound of the same video goes on from where the
  picture was (car speakers or ALSA). The Player shows *Sound only*; Play / Pause, -15 s / +15 s
  and Stop work for the sound. Other pages, closing the app or another screen in front keep the
  sound; another video cannot be started meanwhile.
- **Picture allowed again:** it does not come back by itself (no video popping up at a red
  light). Play brings it back where the sound is.
- With *Audio output: Off*, or a YouTube link still being looked up, playback stops as before.
  A paused video stays paused as sound only.
- Not yet run on a car.

## What changed in 0.4.2

The app icon uses a smaller play symbol within the existing tile.

**Settings > Central display playback while driving** is off by default. When
enabled, the central display can continue playback with a fresh vehicle-speed
signal while the car is moving. The instrument cluster and head-up display
still require the car to be stationary. If the speed signal goes stale,
playback stops on all displays.

## What changed in 0.4.1

- **Clean handover on the cluster and HUD** with a map app on the cluster (e.g. Waze on Cluster)
  and Cluster Lyrics: all of them share cluster-render's `map` window, where layers are stacked
  by class. Cluster Lyrics draws an exclusive overlay, which hid Video Hub's picture (class
  `content`) underneath. The video is now an exclusive overlay (z 900): while it plays, the map
  app's and the lyrics' layers are suspended (kept, not drawn); nothing is hidden before its first
  frame. Stop, moving off, leaving the Player or closing Video Hub drops it, and the map or the
  lyrics come back by themselves, as they were. Only cluster-render's `alert` class stays above.
- In version 0.4.1, playback was parked only. Video on the central display, cluster or HUD while driving is
  not offered.
- Not yet run on a car: the handover with Waze on Cluster and Cluster Lyrics.

## What changed in 0.4.0

Fixes for [issue #24](https://github.com/NamelsMissing/mgu-apps/issues/24) (G31, iDrive 7):

- **Buttons on the page respond again:** where the kit does not run the whole screen (another
  CID size than 1920 x 720, such as the 8.8" display, or *Screen layout: Standard*), the
  renderer still sent the page's touches to the app, but the kit only handled the header's
  tabs and dropped every other tap. Library entries, -15 s / +15 s, Stop, Back to list,
  Check again, Logs and the Fix chips did nothing; only the tabs and the HMI's own bar
  buttons worked. The kit now runs a tapped page button there too (`kit/runtime/display.js`;
  every kit app benefits once rebuilt).
- **Sound on the car speakers:** new *Audio output: Car speakers (recommended)*. Like
  GameStation 0.14.0, Video Hub borrows the CarLifeMedia source (unused outside China): it is
  marked available while a video plays, connected to the front speakers, and the PCM goes
  through the Store tool `mgu-gamestation-audio` 0.3.0 (0.3.1 since Video Hub 0.4.3: the helper starts on the car) (now required by Video Hub, installed with
  it). The connection is released when playback stops. *ALSA* needs an `aplay` that no stock
  MGU has; with ALSA chosen and no `aplay`, Video Hub now plays on the car speakers instead.
- **Connection: the chips do something.** A row that is not ready (*Fix* / *Wait*) answers a
  tap: Audio switches to the car speakers (or tries the car route again), the others check
  again. *Audio: Off* offers *Turn on*.
- Not yet run on a car: the CarLifeMedia route for video sound (tested on GameStation).

## What changed in 0.3.3

- **YouTube is built in:** Video Hub now requires the Store tool `mgu-video-ytdlp` 1.1.0, so the
  Store installs yt-dlp with it. The tool brings its own JavaScript engine (QuickJS-ng) for YouTube's
  challenges and needs only `mgu-python` from the Store's own source: **no extra source to add.**
  Node.js 22 is used instead when it is installed (faster).
- Not yet run on a car: a YouTube lookup with QuickJS on the MGU's CPU.

## What changed in 0.3.2

- **YouTube links can play now:** the new, optional Store tool **Video Hub YouTube
  (yt-dlp)** (`mgu-video-ytdlp`, [native/video-ytdlp](../../native/video-ytdlp/README.md))
  brings yt-dlp 2026.12.06. It runs in the Store's Python 3.12 (`mgu-python`) and solves
  YouTube's JavaScript challenges in Node.js 22 (`jap-node22`), the way RideTube does.
  Video Hub finds it in `/var/opt/mgu-video-ytdlp/current/`.
- **To use it:** add the source `JustAnotherPU/mgu-apps` (Releases) once in the MGU Store
  (it publishes `jap-node22`), then install *Video Hub YouTube (yt-dlp)* from this source.
  Local videos need none of this, so Video Hub does not require the tool.
- The YouTube lookup may now take up to 60 s (was 25 s): starting Python and solving the
  challenge on the MGU's CPU takes longer than on a PC.
- Not yet run on a car: the tool, and how long a lookup takes there.

## What changed in 0.3.1

- **FFmpeg comes with the app** ([issue #23](https://github.com/NamelsMissing/mgu-apps/issues/23)):
  until now Video Hub expected an `ffmpeg` on the head unit, which no iDrive 7 has, so
  the Connection page said *ffmpeg: Not installed* and nothing played. The Store now
  installs the new tool **`mgu-video-ffmpeg`** with Video Hub: a static x86-64 FFmpeg
  7.1.6 built for exactly what the app uses ([native/video-ffmpeg](../../native/video-ffmpeg/README.md)),
  under `/var/opt/mgu-video-ffmpeg/current/`. Video Hub looks there after its `PATH`
  and `data/bin`. Update Video Hub in the Store; nothing to copy by hand.
- **yt-dlp is not part of this version** (since 0.3.2: optional tool, see above).
- Not yet run on a car: decoding speed of the software decoder on the MGU's CPU.

## What changed in 0.3.0

New: video on the instrument cluster and the head-up display

- **Settings > Also show video on (parked):** *Central display only* (default),
  *Instrument cluster*, *Head-up display* or *Cluster and HUD*. The picture the
  player shows is then also drawn in the middle of the cluster (cluster-render
  target `map`, 852 x 480 in 16:9) and/or in the HUD (target `hud`, 800 x 450).
- Same parked-only rule as the player: the cluster / HUD picture exists only
  while a video plays or is paused on the Player page and the car stands still
  with a fresh speed signal. Moving, a stale speed signal, Stop, leaving the
  Player page or closing the app drops the layers at once, so the stock
  cluster and HUD content come straight back.
- Needs the **cluster-render** service from `robertnisipeanu/idrive-apps`
  (installed with Waze on Cluster, Custom Cluster or Cluster Lyrics). Video Hub
  does not require it in the Store catalog: without it the Connection page says
  so and the central display works as before.
- Cluster 15 frames per second, HUD 10 (as upstream's HUD map). A paused
  picture is sent again every 2 s so the service does not mark it stalled.
- The Player shows where the picture is (CID / Cluster / HUD chips); the
  Connection page has one line per output with the reason when it is not shown
  (service missing, slot held by the stock HMI, no HUD on this car, refused).
- **Not verified on the car yet:** frame rate the cluster upload budget allows,
  coexistence with Waze on Cluster (the display holds at most two video
  buffers) and HUD behaviour during warnings.

Interface

- New look: gradient cards, a coloured 16:9 cover per video (the colour follows
  the title), a *Now playing* marker, round play / pause / +-15 s controls,
  a progress bar in the theme colour, state chips, and the Connection
  checklist as small cards with Ready / Wait / Off / Fix.
- Touch targets, their order for the controller, and all bar buttons are
  unchanged.

Fixes

- **Sound ran ahead of the picture after every stall.** Video is paced by the
  app, sound by ffmpeg in real time; when the stream or a USB stick stalled,
  the picture waited and the sound did not. The audio pair is now held while
  no frame can be shown (also at the start, until the first frame) and
  continued with the next frame.
- **An audio problem turned into a player error.** "aplay missing" or an audio
  output error was stored as the player's error: after Stop, Play restarted the
  video from 0:00 instead of where it stopped, and a later real decoder error
  was hidden behind the audio message. Audio problems are now a separate
  warning.
- Single low-9 and high-reversed quotation marks in titles were shown as `?`.

## What changed in 0.2.0

Interface

- The page tabs (Library, YouTube, Player, Connection) are the kit's own header
  tabs now, as in the other apps: touch them, or push the controller up. The
  app no longer draws a second header, so the pages got about 80 px taller.
- The **Colour theme** setting works (0.1.x ignored it and always drew blue).
- Lists show eight videos per page as wide rows with the full title, source and
  size; Previous / Next page properly (0.1.4 could land on a page that showed
  only the last video).
- The player draws the picture in 16:9. 0.1.4 handed the renderer a
  1180 x 342 rectangle, which is 3.45:1.
- The player shows the title, elapsed time, total length and a progress bar,
  and has Play again at the end. +15 s is not offered in the last 15 seconds.
- YouTube links show the video's title and length once they have been played
  (yt-dlp reports both); until then the ID is shown.
- Messages disappear by themselves after 6 to 10 seconds instead of staying
  until the next tab change.
- Connection is a checklist with one line per requirement and the reason when
  one is not met. **Check again** looks for ffmpeg / yt-dlp / aplay again, so
  tools installed while the app runs are found without a restart.
- Phone page: lists the uploaded videos and saved links and can delete them
  (0.1.x had no way to free the 768 MiB upload quota). Deleting a video that is
  playing stops it first. USB media is never listed or deleted.
- Bar buttons: **Next page**, **Play / Pause**, **Back**, **Audio EQ**,
  **Settings**. Play / Pause on a list resumes the last video where it stopped.

Fixes

- **Fast-forward after pause.** ffmpeg's `-re` pacing follows the wall clock,
  so a decoder continued after SIGSTOP raced through the time it had been
  stopped: a 3.5 s pause played 59 frames (4 s of video) in the next half
  second. The app now paces the frames itself (15 per second) and the decoder
  simply waits on its full output pipe while paused.
- **QR never appeared when Wi-Fi came up after the app.** The MGU's address was
  read once at start. It is looked up again every 3 seconds now.
- **Seeking a YouTube video ran yt-dlp again** (up to 25 s each time). The
  resolved stream is reused for 10 minutes; it is dropped when it yields no
  picture.
- **Missing yt-dlp left the player "resolving" forever**, and was reported as
  an uplink problem when the uplink was down too.
- **Leaked frame buffers.** A killed app left its `/dev/shm/mgu-video-vhub-*`
  file (1 to 2.3 MB of RAM each) behind. Buffers of processes that no longer
  exist are removed at start.
- The phone server retries when its port is still held by an old instance.
- A duplicate upload answered with the full file-system path of the video; it
  now says that a video of that name exists.
- The first decoded frame is awaited before the picture is shown (an empty
  I420 buffer is green).
- The diagnostic log is written once per burst of events instead of once per
  event (errors still at once, everything on exit).
- The Audio EQ sheet is in English like the rest of the app and uses the theme.

Not changed: the parked-only rule, the phone pairing token, the uplink proxies
and the `mgu-video-net` root helper (still 0.1.0).

The pause, pacing, end-of-file, resolver-cache and stop-condition behaviour is
covered by host tests with a real ffmpeg. **Nothing in 0.2.0 has been run on a
head unit yet**: the 16:9 picture, the header tabs with the controller and the
A/V offset after a pause need a check in the car.

## Features

- **Library** scans the app's own `data/videos` and readable USB media under
  `/media`, `/run/media`, `/mnt/usb` and `/mnt/media_rw` (read-only, up to 300 files).
  MP4, MOV, M4V, MKV, WebM and AVI are listed; actual codec support depends on ffmpeg.
- **Phone import**: temporary random QR token, port 18879, private-local-network
  clients only; uploads are streamed into `data/videos`. Files must be 256 MiB
  or less; the imported library is limited to 768 MiB. Existing files are not
  overwritten. Videos on USB are not copied. The `mgu-video-net` root helper
  opens TCP 18879 only on BMW's `wlan_bridge` while the application HTTP server
  answers its local health probe, and removes its own rule when the app stops.
- **YouTube**: send a public video URL using the phone page, keep saved IDs in
  `data/youtube.json`. Optional `yt-dlp` resolves one online stream per URL;
  optional `ffmpeg` decodes it live. It is not a YouTube download service.
- **MGU Store tethering**: the installed app package requests `mguInternet: true`
  so `mgu-uplink` can route the OAP app UID. Its Connection screen distinguishes
  an offline Store uplink from a Store that is online but has not routed the app.
  A private HTTPS CONNECT proxy resolves through the per-app Store lease DNS;
  yt-dlp uses an authenticated proxy, and FFmpeg uses a separate loopback-only
  CDN proxy restricted to `*.googlevideo.com:443` because FFmpeg does not send
  HTTP proxy authentication headers in the tested version. Neither proxy
  exposes a listening port on the car's Wi-Fi interfaces.
- **Player**: video over mgu-render's protocol v4 (I420 frames in a 3-slot
  `/dev/shm/mgu-video-*` ring, 15 frames per second, paced by the app);
  pause/resume, 15-second seek, play again, stop. Touch targets and iDrive
  navigation are provided by the shared MGU kit.
- **Diagnostics / Logs**: open **Connection → Logs**
  to view the latest events and scan a QR code that downloads a JSON report
  directly to the phone. Alternatively open the existing phone companion page
  and tap **Download diagnostic JSON**. The bounded log survives app restarts
  in `data/video-hub-diagnostics.json`. It records app startup, tool availability,
  uplink and Wi-Fi/firewall state changes, renderer and parked-guard status,
  media imports and YouTube links, playback attempts, ffmpeg/yt-dlp errors,
  first decoded frames and process exits. Pairing tokens, proxy credentials and
  signed stream URLs are not included.
- **Safety**: start is blocked without a fresh valid speed signal at or below
  0.5 km/h. Playback stops if the signal goes stale, speed rises, or the app
  leaves the main page. Parked use only.

## Important requirements / what has not been verified

The OAP Node 8 application runtime itself **cannot decode video**. Since 0.3.1 the
Store installs the decoder with the app (tool `mgu-video-ffmpeg`, a static FFmpeg in
`/var/opt/mgu-video-ffmpeg/current/`); it does not modify system codecs.
`ffmpeg`, `yt-dlp` and `aplay` are looked up in the app's `PATH`, then in
the app's own `data/bin` folder and then in that tool folder (whether the head unit allows executing files
from there has not been verified); `MGU_FFMPEG` and `MGU_YTDLP` override the
names.
The renderer must report native `video` capability (`mgu-renderd` / mgu-render
protocol v4). Without these, the app still opens its library and connection
page, but actual video playback is explicitly disabled.

For YouTube, also install/configure `yt-dlp` in the MGU's app environment and
provide a working Internet uplink. **MGU Store Internet access alone does not
install `yt-dlp`, `ffmpeg` or the JavaScript engine required by recent yt-dlp
releases.** YouTube URLs and streams can change, so
playback is best-effort and may be unavailable. An official YouTube iframe
cannot run inside this OAP renderer because it is **not a web browser**.
Use the service according to YouTube's terms and rights applicable to the video.

Sound is **off by default**. The Settings option "ALSA" tries to pipe audio
from ffmpeg into `aplay`; this is an experiment, not verified BMW audio routing.
Do not assume sound works until tested on the real MGU. Decoder resolution
defaults to 640×360 at 15 fps to reduce CPU demand.

The following must be checked on the actual vehicle:

1. Whether `ffmpeg`, `yt-dlp`, and optionally `aplay` exist and execute as the
   OAP application user. Do not use an untrusted executable.
2. Whether the video renderer capability is present on the installed version.
3. Whether USB mounts are readable from the OAP app sandbox, and where they
   appear. If hidden, transfer to the app-private `data/videos` folder.
4. Connection must show **Phone import ... ready** before the private QR
   is displayed. The companion's `listen()` alone does not open BMW's INPUT
   firewall. `mgu-video-net` manages a *separate*, tagged `nftables` rule in
   `ip filter input`; it never removes Phone Terminal's rule for port 18890.
   The phone must still be connected over reachable BMW CarPlay Wi-Fi Direct.
5. Audio device routing, playback performance, and exact synchronization.

### MGU Store Internet / tethering (0.1.3)

1. Ensure the Store's **mgu-uplink** is installed. For Wi-Fi tethering, open
   **MGU Store → Settings → Wi-Fi** and connect to the phone's personal hotspot;
   alternatively connect an unlocked iPhone via USB with Personal Hotspot on
   (accept the phone's Trust dialog), or use a supported USB tether/network
   adapter. The Store should show **Online**.
2. Update **MGU Video Hub to 0.1.3** *after* the MGU Store uplink is installed.
   mgu-deploy then registers `mgu_video_hub` in the uplink's `apps.d` list.
   Reinstallation matters: simply changing `app.json` without rebuilding and
   installing the package does not grant Internet access.
3. Check Video Hub → **Connection** → **Internet**. `ROUTED - DNS
   proxy ready` means this app's own uplink lease and local DNS proxy exist.
   It does **not** guarantee YouTube is reachable or that the missing video
   binaries are installed. `Store online - app not routed` means the Store has
   a link but this app has no per-app lease; check its registration/reinstall.

The MGU shell's `curl https://www.youtube.com` may still fail even when the
app is routed because the head unit's global resolver is `127.0.0.1` and
root is not automatically an uplink-approved app UID. **Do not change** the
stock global route or `/etc/resolv.conf` for this feature.

Read-only diagnostics from Phone Terminal:

```sh
ls -l /run/mgu-uplink/lease.json /var/opt/mgu-uplink/apps.d/mgu_video_hub
find /var/opt/public/oap -type f -name uplink.json 2>/dev/null
```

The app's package must contain `"mguInternet": true` at the top level of its
installed `package.json`, which the build script copies from `app.json`.

### Collecting logs

1. Reproduce the problem with the car parked.
2. Open **Connection → Logs**. Scan the download QR using the
   phone connected to the BMW's Wi-Fi Direct network, or scan the original
   Connection QR, open the phone page and use **Download diagnostic JSON**.
3. Save the downloaded `mgu-video-hub-diagnostics.json` in Files and attach it
   to the support conversation. The report includes the current capabilities,
   Store internet lease state, video renderer, network helper and bounded
   timestamped events. It does not require a working decoder to collect logs.

Read-only fallback through Phone Terminal:

```sh
find /var/opt/public/oap -type f -name video-hub-diagnostics.json 2>/dev/null
```

The JSON log is kept in the app's own data directory (max 350 events and
160 KiB). Download uses the existing random phone pairing token and the
existing firewall helper on TCP 18879; no new external port is opened.

This is a functional app codebase with an unverified HU-dependent decoder and
audio path. No BMW proprietary SDK, copyrighted videos or ffmpeg binary are
included. The MGU Store must build it with the locally extracted `oap-sdk`.

## Build

Install the standard `oap-sdk` into the checkout root on your own PC, or let
MGU Store build against its local SDK on the head unit. From the repository:

```sh
python3 tools/build_store_app.py mgu_video_hub
```

The generated source package is a normal separate Store app, not part of
GameStation. `mgu-repo.json` contains its own version, dependency and build
entry; updates to this app need a version bump.

### Wi-Fi phone-import setup (0.1.2)

Install/update **Video Hub** and its required **Video Hub Network Bridge**
(`mgu-video-net` 0.1.0) from the `main` branch of this repo in MGU Store.
This is a systemd root helper installed separately from the unprivileged OAP
app; no standalone manual `nft` commands or global BMW firewall changes are
necessary. It probes `127.0.0.1:18879/.mgu-video-health` (loopback only),
restores the fixed `wlan_bridge` TCP 18879 accept rule after BMW firewall
reloads, and removes it when Video Hub's HTTP server is no longer listening.
The helper exposes only non-sensitive readiness information on
`127.0.0.1:18979/status`, which the app polls to decide whether to show its QR.
The random QR token is still required by every phone upload/YouTube endpoint.
The bridge's readiness indicates firewall setup succeeded, **not** that a
specific phone has completed an end-to-end connection test.

To diagnose on the MGU via SSH:

```sh
systemctl status mgu-video-net.service
curl -s http://127.0.0.1:18979/status
curl -i http://127.0.0.1:18879/
```

An unauthenticated `/` request returning `403 Invalid pairing token` proves
the local Video Hub HTTP service is listening. Do not publish your QR token.

## Code layout

| File | Role |
|---|---|
| `main.js` | Wiring: state, kit hooks, the view model the pages are drawn from |
| `ui.js` | All drawing (lists, player, connection, logs); no state |
| `safety.js` | Parked-only gate (fresh speed value at or below 0.5 km/h) |
| `video_bridge.js` | ffmpeg / yt-dlp processes, frame pacing, the renderer's frame buffer |
| `links.js` | Saved YouTube links with title and length |
| `media.js` | Library scan, upload names, paging |
| `companion.js`, `phone_page.js` | Phone page and its HTTP server |
| `uplink.js`, `network_status.js` | MGU Store Internet proxies, firewall helper status |
| `diagnostics.js` | Bounded, redacted event log |
| `audio_eq.js` | Audio EQ sheet |

## Host tests

```sh
node tests/video_hub.test.js
node tests/video_hub_core.test.js    # parked gate, links, paced decoder, companion library
node tests/video_hub_ui.test.js      # every page drawn; VIDEO_HUB_UI_DUMP=<dir> writes PNGs
node tests/video_hub_app.test.js     # main.js: pages, bar buttons, every stop condition
node tests/video_hub_network.test.js
node tests/video_hub_uplink.test.js
node tests/video_hub_diagnostics.test.js
python3 -c "import json,sys;sys.path.insert(0,'kit/tools');from build import build_ui;build_ui(json.load(open('apps/mgu_video_hub/app.json')))"
```

## Audio EQ (0.1.1)

ALSA audio now goes through the shared `mgu-equalizer-dsp` 0.2.0 PCM service
before `aplay`. Install the updated Store dependency. The **Audio EQ** menu
opens an in-app sheet for band gain and DSP/bypass changes during playback.
It retains the existing stop-on-leave, focus and vehicle-movement rules.
When the service is missing or stops responding, the stream falls back to
unchanged PCM; it does not claim active filtering. ALSA output into the car
still needs a compatible real MGU route. Stock CarPlay/radio are not connected
to this DSP. See [Equalizer DSP](../equalizer/README.md).
