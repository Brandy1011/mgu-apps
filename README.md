# MGU Apps for BMW iDrive 7

Community-made apps for **BMW iDrive 7** head units (**MGU**). You install and update them through **[MGU Store](https://github.com/robertnisipeanu/mgu-store)** directly in the car.

The apps are developed primarily for a BMW 3 Series Touring (G21). Some behavior has been verified in the vehicle; other features have only offline tests or still need an on-car check. Hardware and software differences between vehicles can affect the results.

## Add this repository to MGU Store

> [!IMPORTANT]
> The GitHub account is called **NamelsMissing**. The letter after "Name" is a **lowercase L**, not a capital **i**.
> On the iDrive screen `l` and `I` look the same, so most people type **NameIsMissing**. That account is not this one, and the Store answers *"Not found or private"*.

**The easy fix: type everything in lowercase.** GitHub ignores upper and lower case in account and repository names, and in lowercase you can tell the letters apart (`l` has no dot, `i` has one):

```text
namelsmissing/mgu-apps
```

Spelled out: **n a m e L s m i s s i n g** / **m g u - a p p s**

### Step by step in the car

1. Park the car and make sure MGU Store has internet, for example your phone's hotspot under **Settings → Wi-Fi**.
2. In MGU Store, open **Settings** and tap **+ Add source**.
3. Enter `namelsmissing/mgu-apps`. The repository is public and works without GitHub sign-in.
4. If the name is correct, the Store lists what the repository offers. Choose the branch **main** (marked *Default branch*). For normal installations use the default branch; test branches may contain incomplete changes.
5. The source now appears under **Settings → Sources** with *Branch main*.
6. Go to the **Store** tab, choose an app and tap **Install**. If an app needs extra background components, the Store installs them with it.

### Even easier: add it from your phone

You don't have to type on the car at all:

1. In MGU Store open **Settings → Phone access → On**.
2. Connect your phone to a network that can reach the MGU phone-access page, then scan the QR code.
3. On the phone page, add a source and **paste** this link (copy it from here):
   `https://github.com/NamelsMissing/mgu-apps`
4. Choose the branch **main** as above, then turn **Phone access** off again.

### Something went wrong?

| Message | What to do |
| --- | --- |
| *Not found or private* | You almost certainly typed a capital **I**. Type it again, all in lowercase: `namelsmissing/mgu-apps`. |
| *Offline* | MGU Store has no internet. Connect it under **Settings → Wi-Fi** and try again. |
| *GitHub limit reached* | GitHub is limiting requests for now. Wait a while and try again. |

**Updates:** tap **Check now** in MGU Store's **Settings**. New versions of the apps from this repository then appear in the Store.

**Requirements:** an iDrive 7 head unit (MGU) with root access and MGU Store installed. How to get there is explained in the [MGU Store guide](https://github.com/robertnisipeanu/mgu-store#requirements).

## Apps available from this main source

Version numbers below are those in the **main** store catalog. **Stable** is the maintainer's release classification for basic app use; it does not mean every feature, hardware variant or vehicle control path has been validated. **Beta / Experimental** identifies apps not yet classified as stable. Individual experimental features and safety restrictions remain documented. Versions below are repository versions on `main`, **not a readout of what is installed in your car**. Consult each app's guide and its vehicle-verification notes before operating it.

### Comfort and vehicle

| App | Version | Status | What it does |
| --- | --- | --- | --- |
| [**Heating Comfort**](apps/g21_wheelheat/README.md) | **0.6.1** | Stable / vehicle-specific | Automatic seat and steering-wheel heating, BDC / seat-module detection, saved settings, background startup, manual controls and logs; 0.5.6 detects cold starts without relying on the start reason (MGU boot gap and drive-ready heartbeat) and adds a start-conditions diagnosis. Separate seat-module writes are opt-in and experimental; ECU acceptance varies by vehicle. |
| [**DPF Monitor**](apps/dpf_monitor/README.md) | **0.2.8** | Stable | Requests diesel particulate-filter measurements and regeneration-history values from the DDE. |
| [**Eco Coach**](apps/eco_coach/README.md) | **0.2.0** | Experimental | Analyses your driving for fuel (score, tips, consumption by speed, gear, slope, temperature, driving mode) and runs an interactive consumption test: steady speeds in two gears, three ways to accelerate, two ways to roll out, ECO PRO and Sport vs Comfort. Diesel and petrol. Not yet tested in the car; the fuel figure comes from the engine unit or the car's injection signal. |
| [**Ambient Lighting**](apps/g21_ambient/README.md) | **0.4.8** | Experimental | Reads the OEM BMW ambient-color status and offers manual selection of menu slots 1–12 with separate setter/readback feedback. Includes RGB previews, saved looks and carefully gated BDC LIN testing; aftermarket LED control is not yet verified. |

### Screens and cluster

| App | Version | Status | What it does |
| --- | --- | --- | --- |
| [**GIF Home**](apps/gif_home/README.md) | **0.4.1** | Stable | Animated iDrive home widget with a local GIF library, phone management, groups and playlists. |
| [**Custom Cluster**](apps/custom_cluster/README.md) | **0.8.1** | Experimental | Alternative KOMBI layouts including Live Cockpit and 6WB, ambient-light and drive-mode colours, live preview, smooth gauges and optional map window or full black backdrop. Manual tests require P; optional automatic driving mode remains unverified on the vehicle. Stale speed/RPM data or display loss releases owned layers; the start-up intro remains disabled after a reported KOMBI restart. Central Check Control pop-up visibility is unverified; use only while safely parked. |
| [**Cluster Lyrics**](apps/cluster_lyrics/README.md) | **0.1.6** | Stable | Spotify lyrics on the iDrive screen, optionally in the cluster map region, including an overlay mode with Waze visible. The app supports background startup; display and lyric availability depend on Spotify data and network access. |

### Entertainment

| App | Version | Status | What it does |
| --- | --- | --- | --- |
| [**Game Station**](apps/mgu_gamestation/README.md) | **0.18.0** | Stable | Offline retro emulators with optional passenger play with a console overview (console pictures, freely arranged order), GPU fullscreen incl. absolute whole-screen mode, direct native video with fallback and catch-up frame pacing, game audio on the car speakers (CarLifeMedia route, as Moonride; elastic queue with rate control) or a paired phone, native NES/SNES/Game Boy/Mega Drive/Master System/Game Gear, experimental PlayStation, Nintendo DS (melonDS), Nintendo 64 (software), SuperGrafx, PC Engine CD, Lynx, ColecoVision, Vectrex, Atari 5200/800, Pokémon mini, Neo Geo (AES/MVS, CD) and Mega-CD with BIOS upload from the phone, box art, optional cluster/HUD mirror, iDrive or phone controls including phone-paired Bluetooth gamepads. Individual cores, performance and audio routes may still need vehicle validation. |
| [**Video Hub**](apps/mgu_video_hub/README.md) | **0.4.9** | Experimental | Local videos and YouTube links with Store-installed FFmpeg and yt-dlp (integrated QuickJS-ng), sound on the car speakers (CarLifeMedia via `mgu-gamestation-audio`), sound only while driving (picture off), optional playback on the central display while driving, optionally mirrored to the instrument cluster and HUD while parked (needs cluster-render); web video needs internet. |

### Sound

| App | Version | Status | What it does |
| --- | --- | --- | --- |
| [**Equalizer DSP**](apps/equalizer/README.md) | **0.5.0** | Stable | Parametric 15-band EQ with peaking and shelving filters, CarPlay live EQ, BMW sound controls and saved presets. |
| [**Active Sound**](apps/active_sound/README.md) | **0.6.5** | Stable | Active sound design: 21 synthesized engine sounds (inline-6, V8, V10, V12, rotary, boxer, six diesels incl. big rig with engine brake, electric, turbine) following real rpm and torque; subtle factory-ASD character by default; exhaust pipe model with stereo banks, each tunable (pops, bangs, bass, rasp, resonance, turbo, blow-off, engine brake ...). Plays on the phone via QR code (mixes with music; through CarPlay/Bluetooth; needs **Active Sound Phone Port**), **mixed into the CarPlay music on the head unit** (0.6.0, through the Equalizer's CarPlay filter; needs **Equalizer PCM DSP** 0.4.2 and the CarPlay switch in the Equalizer app), or through BMW's app channels OapGenericOverlay/OapGenericInterrupt (test; the car mutes them while CarPlay plays) or a free BMW media source (needs **Active Sound PCM Output**). |

### Exterior lighting

| App | Version | Status | What it does |
| --- | --- | --- | --- |
| [**Light Show**](apps/light_show/README.md) | **0.4.10** | Stable | Scans supported BDC, headlamp and rear-light controllers; filters and tests individual outputs before allowing them in lighting effects. Includes 3D car view, phone remote, STOP and recovery reporting; 0.4.9 retries temporarily refused TASU transport requests. Requires parked/P checks. |
| [**Light Flasher**](apps/light_flasher/README.md) | **0.1.27** | Stable | Configurable headlamp strobe sequences with a button or short high-beam stalk pulse, recovery and background observation. |

Use lighting effects only while safely parked in P on private ground, with nobody in front of the car. **Light Flasher 0.1.26 does not enforce P or zero speed**, so this is a user safety requirement, not a claim that the software blocks operation while moving. These features send diagnostic commands; acknowledgements do not guarantee physical lamp restoration. See each safety and recovery guide.

### Tools

| App | Version | Status | What it does |
| --- | --- | --- | --- |
| [**Phone Terminal**](apps/mgu_phone_terminal/README.md) | **0.1.8** | Advanced | Temporary phone-browser terminal with QR pairing, commands, output and file downloads. Uses root privileges; verify local reachability and access controls on your MGU before relying on it. |

### Background components installed with apps

The same [store catalog](mgu-repo.json) lists **14 apps** and **12 native helper components**. These tools are dependencies, not additional user-facing MGU apps.

| Helper | Version | Used by |
| --- | --- | --- |
| `mgu-equalizer-dsp` | **0.4.2** | Equalizer DSP, Video Hub, Active Sound (CarPlay mix) and Audio Diagnostics (beta) |
| `mgu-game-net` | **0.1.0** | GameStation phone controllers |
| `mgu-gamestation-audio` | **0.4.1** | GameStation and Video Hub PCM output service (nobody + `mgu_alsa`) into the car speakers' SmartX endpoint, with an elastic queue, silence through gaps and dynamic rate control; ends at once after closing the endpoint |
| `mgu-gamestation-retro` | **0.7.0** | On-demand GameStation native cartridge and disc cores, including melonDS, ParaLLEl N64, Supafaust, Gambatte, BlastEm, Beetle SuperGrafx, Handy, Gearcoleco, vecx, Atari800, PokeMini, Geolith, ClownMDEmu and threaded direct video |
| `mgu-gif-net` | **0.1.0** | GIF Home phone management |
| `mgu-light-net` | **0.1.0** | Light Show phone remote |
| `mgu-phone-bridge` | **0.1.6** | Phone Terminal |
| `mgu-sound-net` | **0.1.0** | Active Sound phone link |
| `mgu-sound-pcm` | **0.1.101** | Active Sound head-unit output |
| `mgu-video-ffmpeg` | **1.0.0** | Video Hub decoder (static FFmpeg 7.1.6) |
| `mgu-video-ytdlp` | **1.1.1** | Video Hub YouTube: yt-dlp 2026.12.06 with QuickJS-ng and its own CA bundle (certifi 2026.11.20) (needs `mgu-python`; uses Node.js 22 when installed) |
| `mgu-video-net` | **0.1.0** | Video Hub phone import |

App and tool version numbers are maintained in `apps/*/app.json` and `native/*/component.json`, respectively; `mgu-repo.json` must match those files. Do not raise version numbers just to refresh documentation. A Store install or update also depends on the actual SDK, network access and vehicle setup.

### Apps moved to other repositories

These apps are **not** in the main MGU Store catalog. Add the linked repository separately:

| App | Location | Note |
| --- | --- | --- |
| [**Blitzer Status**](https://github.com/NamelsMissing/mgu-apps-beta/tree/main/apps/blitzer_status) | [MGU Apps Beta](https://github.com/NamelsMissing/mgu-apps-beta) | Version **0.1.0**. Receives iPhone Shortcuts foreground open/close events and optionally shows the last report in the cluster map window. Its companion phone-port tool moved with it. This does **not** prove Blitzer.de's background mode is running. |
| [**Audio Diagnostics**](https://github.com/NamelsMissing/mgu-apps-beta/tree/main/apps/mgu_audio_diagnostics) | [MGU Apps Beta](https://github.com/NamelsMissing/mgu-apps-beta) | Version **0.1.3**. Read-only CarPlay, AudioManager, SmartX, ALSA and PCM diagnostics; requires shared renderer, input gate and Equalizer PCM DSP. |
| [**GameSnacks**](https://github.com/NamelsMissing/mgu-apps-beta/tree/main/apps/mgu_gamesnacks) | [MGU Apps Beta](https://github.com/NamelsMissing/mgu-apps-beta) | Version **0.2.0**. Parked-only mini-games and optional web mirror. |
| [**AI Companion**](https://github.com/NamelsMissing/mgu-chatgpt-bridge/tree/main/apps/mgu_chatgpt_bridge) | [BMW AI Bridge](https://github.com/NamelsMissing/mgu-chatgpt-bridge) | iDrive 7 setup and status screen for Tailscale, QR pairing with the Pi, a head-unit system check, access to the Pi's mobile console, and direct MotorScope service-history pairing. Requires the [BMW AI Companion Agent](https://github.com/NamelsMissing/mgu-chatgpt-bridge/blob/main/native/mgu-ai-agent/component.json). |
| [**Vehicle Data**](https://github.com/NamelsMissing/mgu-chatgpt-bridge/tree/main/apps/vehicle_data) | [BMW AI Bridge](https://github.com/NamelsMissing/mgu-chatgpt-bridge) | Autostarts on the MGU and reads mileage, CBS, service history, Check Control, tyre data, faults, DPF and trip telemetry. The Companion Agent sends those data to the [BMW AI Raspberry Pi server](https://github.com/NamelsMissing/mgu-chatgpt-bridge/blob/main/docs/PI-SERVER.md). |

The BMW AI Pi dashboard runs on a separate Raspberry Pi. For dashboard pairing, install the [Tailscale background tool](https://github.com/IterioDev/car-apps) on the MGU. See the [complete BMW AI component and setup guide](https://github.com/NamelsMissing/mgu-chatgpt-bridge#mgu-apps-and-dependencies).

For Blitzer Status, first update Custom Cluster to **0.6.11** or newer if you use it, then reinstall Blitzer Status from **beta** and replace the two iPhone Shortcut URLs with those shown by the app. Keep both repository sources in MGU Store for other apps and shared components.

**Avoid an older duplicate:** The beta catalog also contains Heating Comfort **0.5.1**. Install Heating Comfort **0.6.1** from this **main** source rather than the older beta entry.

## Good to know

- **Unofficial:** this project is not made or endorsed by BMW.
- **Only while parked:** set up and use games, videos, light and cluster functions only when the car is safely parked.
- **Not every command reaches the car:** when an app says a command was sent, that doesn't always mean the car carried it out. Each app's guide lists what is confirmed.
- **Phone Terminal runs commands with full rights (root).** Use it only on your own network, never make it reachable from the internet, and end the session when you're done.
- **Before you install:** keep a backup of your head-unit software and make sure the car has stable power.

## For developers

This repository contains the apps' source code and build tools, but no BMW SDK. MGU Store builds the apps on the head unit using the SDK that is already there.

| Resource | Description |
| --- | --- |
| [App source](apps/) | Source code and a detailed guide for each app |
| [Store catalog](mgu-repo.json) | All components, versions and dependencies the Store reads |
| [Store installation notes](STORE_INSTALLATION.md) | Autostart and settings behaviour after Store updates |
| [Equalizer DSP notes](native/equalizer-dsp/README.md) | DSP design, audio routing and limits |
| [BMW audio integration report](docs/equalizer-audio-integration.md) | BMW MediaPlayer A/B test, CarPlay evidence and vehicle verification |
| [ECU/PRG review](docs/ecu-prg-review-2026-11-03.md) | Technical diagnostic research |

**Privacy:** never upload BMW SDK files, diagnostic PRG files, SSH keys, VINs, personal data or logs that contain sensitive vehicle information.

## Credits

These apps would not exist without the work of:

- **[cauliflowermossgrape](https://github.com/cauliflowermossgrape)** for the [idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) kit, the iDrive 7 app framework these apps are built on.
- **[robertnisipeanu](https://github.com/robertnisipeanu)** for [MGU Store](https://github.com/robertnisipeanu/mgu-store), which installs, builds and updates these apps directly in the car.

Thank you both!

---

## License

Copyright (C) 2026 NamelsMissing

Original code and contributions by NamelsMissing are licensed under the
**GNU General Public License v3.0 only** (`GPL-3.0-only`), except where
explicitly stated otherwise. See [LICENSE](LICENSE) for the full terms.
Redistributions must preserve the applicable copyright and license notices.

Third-party code and components retain their respective licenses and copyright
notices, including the MIT-licensed app kit and QR generators, MPL-2.0-covered
cluster components, and the separately licensed GPL-2.0 GameStation app.
See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the license files,
source headers and notices included with each app and dependency.

Project: https://github.com/NamelsMissing/mgu-apps

