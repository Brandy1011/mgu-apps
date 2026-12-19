# GameStation Retro Cores 0.7.0

0.7.0 adds eight cores for eleven consoles (GameStation 0.18.0 shows them as experimental):

| Console (GameStation id) | Core (`.so`) | Files | BIOS in `data/bios/<id>` |
|---|---|---|---|
| PC Engine SuperGrafx (`sgx`) | Beetle SuperGrafx (`sgx.so`) | `.sgx` | – |
| PC Engine CD / TurboGrafx-CD (`pcecd`) | Beetle SuperGrafx (`sgx.so`) | `.chd` | `syscard3.pce` (required) |
| Atari Lynx (`lynx`) | Handy (`lynx.so`) | `.lnx`, BS93 homebrew | `lynxboot.img` (optional, built-in boot otherwise) |
| ColecoVision (`coleco`) | Gearcoleco (`coleco.so`) | `.col` | `colecovision.rom` (required) |
| Vectrex (`vectrex`) | vecx (`vectrex.so`) | `.vec` | – (BIOS and Mine Storm built in) |
| Atari 5200 (`a5200`) | Atari800 (`a800.so`) | `.a52` | – (Altirra 5200 OS built in) |
| Atari 400/800/XL/XE (`a800`) | Atari800 (`a800.so`) | `.xex`, `.atr`, `.car` | – (Altirra OS and BASIC built in) |
| Pokémon mini (`pokemini`) | PokeMini (`pokemini.so`) | `.min` | `bios.min` (optional, free BIOS otherwise) |
| Neo Geo AES / MVS (`neogeo`) | Geolith (`neogeo.so`) | `.neo` | `aes.zip` (home console) or `neogeo.zip` (arcade), required |
| Neo Geo CD (`neocd`) | Geolith (`neogeo.so`) | `.chd` | `neocdz.zip` (required) |
| Sega Mega-CD / Sega CD (`megacd`) | ClownMDEmu (`megacd.so`) | `.chd`, `.iso` (data discs) | – (HLE BIOS) |

- **Files from disk.** `sgx`, `pcecd`, `a5200`, `a800`, `neogeo`, `neocd` and `megacd` get the absolute path of the stored file (ROM length 0, as for PlayStation); the extension must be one of the console's. The others are piped as before.
- **BIOS and save folders.** For these consoles the worker answers `GET_SYSTEM_DIRECTORY` / `GET_SAVE_DIRECTORY` with `GS_SYSTEM_DIR` / `GS_SAVE_DIR` (absolute paths; `/dev/null` without). Lynx, Pokémon mini, Neo Geo, Neo Geo CD and Mega-CD write their own save files there when the game unloads (no frontend save, like the DS); GameStation ends their input and gives them two seconds. `GS_NEOGEO_SYSTEM` (`aes`, `mvs`, `uni`) picks the Neo Geo BIOS set.
- **Core options.** System Card 3 for PC Engine CD; NTSC 800XL (64K, no BASIC, SIO acceleration) or 5200 for Atari800; Geolith memory card on, Neo Geo CDZ with its loading speed-ups; PokeMini at 4× with its dot-matrix LCD filter; Lynx rotation automatic.
- **Fast sound.** A core whose sample rate is above 96 kHz (vecx 187.5 kHz, ClownMDEmu's PSG rate of about 224 kHz) is box-averaged down to at most 64 kHz in the worker; the ready packet reports the reduced rate.
- **Logs.** 0.7.0 consoles get the libretro log interface (warnings and errors to stderr, 16 KiB at most); Handy reads it without checking the answer.
- **Beetle SuperGrafx fix** (`tools/retro_patches/sgx.patch`): a CD image that cannot be opened ended the process (an uncaught exception and a write through an unallocated message buffer); now the core reports it and the worker exits with "Retro core rejected the game image".
- `--capabilities` adds `consoles-0.7`. The existing cores are unchanged.

Built with `--toolchain gcc` like 0.5.0: Gearcoleco without LTO (it dropped the glibc 2.17 pins), Geolith with a static zlib, vecx without its OpenGL renderer. tools/glibc217 gained `fmod`/`fmodf` pins and an `fstat64` shim.

0.6.1: the worker answers `mgu-gamestation-retro --capabilities` with the words of what it can do (`skip-video md-sms-gg`) and exits 0; older workers exit 2 without output. GameStation 0.17.0 had read the version from a `component.json` next to the worker, which the Store does not install, so on the car it never used frames without a picture or BlastEm for Master System / Game Gear. GameStation 0.17.1 asks the worker instead. Nothing else changed.

0.6.0 overhauls the worker around the cores (the `*.so` files are unchanged):

- **Faster direct video.** The enlargement and RGB-to-I420 conversion use a 64 K-entry table for 16-bit pixels, a run cache for XRGB8888, row copies and fixed chroma patterns instead of per-pixel divisions: 3–12× faster with the same output (`tests/gamestation_retro_video.test.js` compares 600 picture sizes in all three pixel formats byte for byte with the previous algorithm). It runs on a second thread: the core's frame is copied and converted while the core runs the next one (the newest unconverted frame wins). A frame of a new size is in the ring before the reply announces it. `GS_VIDEO_THREAD=0` converts on the core's thread as before.
- **Pure red and pure blue.** U and V are clamped to 255; before, (255, 0, 0) and (0, 0, 255) overflowed to 0 and showed as green.
- **Frames without a picture.** Bit 31 of the first pad word runs a frame without a picture: the worker answers `GET_AUDIO_VIDEO_ENABLE` with audio only for that frame, converts nothing and replies 0 × 0 (type 2 or 3) with the frame's full sound. GameStation 0.17.0 uses it to catch up with the clock. Older apps never set the bit.
- **Master System and Game Gear on BlastEm.** With a `.sms` or `.gg` name BlastEm's crop is set to the visible 256 × 192 / 160 × 144 (its default crop is made for the Mega Drive).


0.5.1: the MGU has its dynamic loader only at `/lib/ld-linux-x86-64.so.2` (there is no `/lib64`), but the worker binary asked for `/lib64/ld-linux-x86-64.so.2`, so on the car it never started (`not found`, spawn `ENOENT`). The interpreter path is now set to the MGU's loader with `tools/set_elf_interpreter.py` (21 bytes of the program header; the code is unchanged), and the build does the same. To run it on an ordinary Linux host for tests, provide the same path, e.g. `ln -s /lib64/ld-linux-x86-64.so.2 /lib/ld-linux-x86-64.so.2`. GameStation therefore fell back to its JavaScript cores where it has one; with 0.5.1 the native cores start on the car. The cores (`*.so`) are unchanged.

The MGU Store deploys this tool under `/var/opt/mgu-gamestation-retro/current/`. GameStation starts one child for the selected game and closes it on quit or failure. Its paused process waits for a frame request. There are no units, boot services, network sockets or persistent changes to uninstall. The tool targets Linux x86-64 and glibc 2.17 or later.

0.5.0 adds **ParaLLEl N64** (`n64`, built without OpenGL/Vulkan: threaded Angrylion software RDP, HLE RSP for known microcodes with the cxd4 RSP as fallback, Ari64 x86-64 dynarec), and native **Supafaust** (`snes`), **Gambatte** (`gb`) and **BlastEm** (`md`) for the consoles GameStation so far ran in JavaScript. N64 cartridges are passed as a path and mapped read-only like DS cartridges (`.z64`, `.n64`, `.v64`, up to 64 MiB); N64 requests are 24 bytes: the two pad masks, then for each port four i16 analog values (left stick x/y, right stick x/y, libretro range). The save limit is now 512 KiB (the N64 save block is 296,960 bytes). `GS_N64_CPU` (`dynamic_recompiler`, `cached_interpreter`) overrides the CPU core for tests. tools/glibc217 gained a working `_dl_find_object` (C++ exceptions in the statically linked libstdc++, needed by Supafaust), libmvec and newer math/libpthread symbol pins, and the `gs-cc` compiler wrapper.

0.4.0 adds the Nintendo DS core (melonDS) and **direct video**: with a third argument, a `/dev/shm/mgu-video-*` path, the child writes every frame into that file in mgu-render's video format (64-byte header, three I420 slots, full-range BT.601, enlarged by a whole number up to 1536 × 768) and replies with type 3 frames that carry no pixels. Without it the child sends RGBA as before. DS requests are 16 bytes: the two pad masks, then the touch point as libretro pointer coordinates (i16 x, i16 y) and a pressed flag. The DS cartridge is passed as a path and mapped read-only; `GS_SAVE_DIR`, `GS_SYSTEM_DIR` and `GS_NDS_LAYOUT` (`Left/Right`, `Top/Bottom`) set its save folder, optional BIOS folder and screen layout.

The child loads one allowlisted sibling library. An eight-byte little-endian header gives the ROM and optional initial save lengths, followed by those bytes. PlayStation sets the ROM length to zero and passes the validated library path as an argument so the core can read sectors from disk. The child replies with a 24-byte timing header. One eight-byte controller request advances one frame. The child replies with a 24-byte header, RGBA image, interleaved S16_LE stereo PCM and optionally updated save data. The app keeps one request in flight, validates sizes and times out a stalled child. It checks the vehicle and focus gate between requests. The child accesses gpSP cartridges through an anonymous file descriptor, with an unlinked-file fallback.

| Core | Pinned upstream source | Build |
|---|---|---|
| FCEUmm | [fb919fb](https://github.com/libretro/libretro-fceumm/tree/fb919fb6fa881aaa6279b765d480220579e5c606) | NES iNES and NES 2.0, HD packs and NTSC filter omitted, 8 KiB legacy battery RAM validated before start |
| gpSP | [5819380](https://github.com/libretro/gpsp/tree/5819380c2ffb0900219d700a382ee68c464ebb99) | Portable interpreter, built-in GPL BIOS replacement |
| Stella 2014 | [7d1361e](https://github.com/libretro/stella2014-libretro/tree/7d1361e407e63f29e52892655069e5fb4096e691) | Atari 2600 cartridge core |
| ProSystem | [8a88014](https://github.com/libretro/prosystem-libretro/tree/8a88014287c7a01cd568067e5a557d0a2b2a051f) | Atari 7800 cartridge core |
| Beetle PCE Fast | [4cf066e](https://github.com/libretro/beetle-pce-fast-libretro/tree/4cf066e22533186d0cfad85a0fec2aced93e4e29) | PC Engine HuCard frontend, CHD disabled |
| Beetle VB | [d5ae54c](https://github.com/libretro/beetle-vb-libretro/tree/d5ae54c8e23b573a3b34e888b2d48a588027e92c) | Standard 2D video frontend |
| Beetle WonderSwan | [4b01295](https://github.com/libretro/beetle-wswan-libretro/tree/4b01295838ea89e3f1355bbe4cb5cf98aa6108cd) | WonderSwan and Color cartridges |
| Beetle NGP | [a50d5ac](https://github.com/libretro/beetle-ngp-libretro/tree/a50d5ac288a81f2104ddf43195a4efdd15c72227) | Cartridge frontend with flash-file writes disabled |
| PCSX ReARMed | [0f544ce](https://github.com/libretro/pcsx_rearmed/tree/0f544ce1d18ac7dd114cb8f5507f01a29d3cd58c) | Lightrec x86-64 JIT, P.E.Op.S. software GPU, CHD and built-in HLE BIOS |
| melonDS | [4081e83](https://github.com/libretro/melonDS/tree/4081e8358e66f1ea11879560be6b813dfeaab75a) | x86-64 JIT, threaded software renderer, FreeBIOS, no OpenGL or Wi-Fi (GPL-3.0) |
| ParaLLEl N64 | [df52ac4](https://github.com/libretro/parallel-n64/tree/df52ac4) | Angrylion software RDP (threaded), HLE/cxd4 RSP, x86-64 dynarec, no OpenGL/Vulkan (GPL-2.0; cxd4 CC0) |
| Supafaust | [642d1d1](https://github.com/libretro/supafaust/tree/642d1d1) | Mednafen snes_faust, threaded PPU (GPL-2.0) |
| Gambatte | [b14881d](https://github.com/libretro/gambatte-libretro/tree/b14881d) | Game Boy / Color (GPL-2.0) |
| BlastEm | [b910633](https://github.com/libretro/blastem/tree/b910633) | Mega Drive, Master System, Game Gear; x86-64 JIT, built without LTO (GPL-3.0) |
| Beetle SuperGrafx | [9c11dcd](https://github.com/libretro/beetle-supergrafx-libretro/tree/9c11dcd) | SuperGrafx, PC Engine and PC Engine CD (CHD); local CD-error patch (GPL-2.0) |
| Handy | [bc55d46](https://github.com/libretro/libretro-handy/tree/bc55d46) | Atari Lynx (zlib licence) |
| Gearcoleco | [f5b3014](https://github.com/drhelius/Gearcoleco/tree/f5b3014) | ColecoVision, built without LTO (GPL-3.0) |
| vecx | [dccff54](https://github.com/libretro/libretro-vecx/tree/dccff54) | Vectrex, software renderer only (GPL-3.0) |
| Atari800 | [05debff](https://github.com/libretro/libretro-atari800/tree/05debff) | Atari 5200 and 400/800/XL/XE with the built-in Altirra ROMs (GPL-2.0; Altirra ROMs permissive) |
| PokeMini | [132111b](https://github.com/libretro/PokeMini/tree/132111b) | Pokémon mini with its free BIOS (GPL-3.0) |
| Geolith | [b165a0d](https://github.com/libretro/geolith-libretro/tree/b165a0d) | Neo Geo AES/MVS (`.neo`) and Neo Geo CD, static zlib (BSD-3-Clause) |
| ClownMDEmu | [a4e557c](https://github.com/Clownacy/clownmdemu-libretro/tree/a4e557c) | Mega Drive core used for Mega-CD discs, HLE BIOS, CHD/ISO (AGPL-3.0) |

The worker is GPL-2.0-or-later (0.3.0: GPL-2.0-only; widened in 0.4.0 so it can load the GPL-3.0 melonDS core; the same goes for the GPL-3.0 and AGPL-3.0 cores of 0.7.0). Each library carries the upstream license alongside it. Exact source archives, including individual third-party notices, are in `tools/retro_sources`. Rebuild with `python3 tools/build_gamestation_retro.py` using Python 3.12+, Zig 0.14.1, GNU make and GNU strip. The 0.5.0 `nds.so`, `n64.so`, `snes.so`, `gb.so`, `md.so` and worker were built with `--toolchain gcc` (GCC 13.3 on glibc 2.39): `tools/glibc217` pins every glibc symbol to a version in glibc 2.17, its own `_start` binds `__libc_start_main@GLIBC_2.2.5`, libstdc++/libgcc are linked statically, and the script rejects any newer symbol version. The 0.7.0 cores were built the same way. Run `node tests/gamestation_retro.test.js` on Linux x86-64 to exercise the real child and synthetic NES NROM, MMC1 and MMC3, seven other synthetic cartridges, small homebrew-style programs for Lynx, Vectrex, Pokémon mini, ColecoVision (with a stand-in OS-7), Atari 5200/800, SuperGrafx and a header-only Mega-CD disc, the missing-BIOS and broken-CHD errors, original SNES, Game Boy, Mega Drive, N64 and DS test programs and an optional original PlayStation ISO. No commercial ROMs or manufacturer firmware are supplied.
