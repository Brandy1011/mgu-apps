/* SPDX-License-Identifier: GPL-2.0-or-later */
#define _GNU_SOURCE
#include "libretro.h"

#include <dlfcn.h>
#include <stdarg.h>
#include <pthread.h>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

enum { MAX_WIDTH = 768, MAX_HEIGHT = 512, MAX_AUDIO = 4096,
       MAX_ROM = 32 * 1024 * 1024, MAX_SAVE = 512 * 1024 };
#define MAX_NDS_ROM ((size_t)512 * 1024 * 1024)
#define MAX_N64_ROM ((size_t)64 * 1024 * 1024)

static const struct { const char *id, *file; } cores[] = {
    {"nes", "nes.so"}, {"gba", "gba.so"}, {"a26", "a26.so"}, {"pce", "pce.so"},
    {"vb", "vb.so"}, {"ws", "ws.so"}, {"a78", "a78.so"},
    {"ngp", "ngp.so"}, {"ps1", "ps1.so"}, {"nds", "nds.so"}, {"n64", "n64.so"},
    {"snes", "snes.so"}, {"gb", "gb.so"}, {"md", "md.so"},
    /* 0.7.0: one id per console; a core that runs two consoles is listed twice. */
    {"sgx", "sgx.so"}, {"pcecd", "sgx.so"}, {"lynx", "lynx.so"}, {"coleco", "coleco.so"},
    {"vectrex", "vectrex.so"}, {"a5200", "a800.so"}, {"a800", "a800.so"}, {"pokemini", "pokemini.so"},
    {"neogeo", "neogeo.so"}, {"neocd", "neogeo.so"}, {"megacd", "megacd.so"}
};

/* Consoles whose core reads the game from its file (a disc, or a core that opens the file itself), with
 * the extensions it may have. The others get the image through the pipe. */
static const struct { const char *id, *extensions; } by_file[] = {
    {"ps1", ".chd.iso"}, {"nds", ".nds"}, {"n64", ".z64.n64.v64"}, {"sgx", ".sgx"}, {"pcecd", ".chd"},
    {"a5200", ".a52"}, {"a800", ".xex.atr.car"}, {"neogeo", ".neo"}, {"neocd", ".chd"}, {"megacd", ".chd.iso"}
};
/* 0.7.0 consoles: BIOS and save folders come from GS_SYSTEM_DIR / GS_SAVE_DIR (each /dev/null without). */
static const char *const own_dirs[] = {"sgx", "pcecd", "lynx", "coleco", "vectrex", "a5200", "a800",
    "pokemini", "neogeo", "neocd", "megacd"};
/* Consoles whose core writes its own save files into GS_SAVE_DIR (when it unloads the game): their
 * SAVE_RAM is not sent to the app as well. */
static const char *const core_saves[] = {"lynx", "pokemini", "neogeo", "neocd", "megacd"};

static struct retro_game_info_ext content;
static enum retro_pixel_format format = RETRO_PIXEL_FORMAT_0RGB1555;
static uint32_t width, height, input[2];
static uint8_t picture[MAX_WIDTH * MAX_HEIGHT * 4];
static int16_t pcm[MAX_AUDIO * 2];
static size_t samples;
static int frame_error;
static FILE *protocol;
static bool ngp, ps1, nds, n64;
/* Cores with an output rate far above what the app plays (vecx 187.5 kHz, ClownMDEmu's PSG clock of about
 * 224 kHz): every `decimate` stereo samples are averaged into one. 1 for all cores before 0.7.0. */
static unsigned decimate = 1, decimated;
static int32_t decimate_sum[2];
/* Core messages (warnings and errors) on stderr, where the app takes its error text from; at most this much. */
static size_t log_budget = 16384;
/* The console this child runs (argv[1]), and whether it is one of own_dirs. */
static const char *console = "";
static bool dirs_from_env;
/* md core (BlastEm) given a Master System or Game Gear cartridge (by its extension) */
static bool md_sms, md_gg;
/* n64: both analog sticks per port (left = control stick, right = C buttons), libretro range */
static int16_t analog[2][4];
/* nds: the touch screen, as libretro pointer coordinates over the whole picture */
static int16_t pointer_x, pointer_y;
static uint32_t pointer_down;
static const char *save_dir, *system_dir, *nds_layout = "Left/Right";

/* Direct video: frames go to a /dev/shm/mgu-video-* ring the renderer reads by
 * itself (mgu-render "Video": 64-byte header, nslot I420 frames). The picture is
 * enlarged by a whole number first, so the renderer's linear filter keeps pixels sharp. */
enum { VIDEO_SLOTS = 3, VIDEO_HEADER = 64, VIDEO_MAX_SIDE = 2048, VIDEO_MAX_SOURCE = 1024 };
static int video_fd = -1;
static uint8_t *video_map;
static size_t video_size;
static uint32_t video_seq, video_slot, out_w, out_h;
/* The converter's own state (the video thread's, or the main thread's without one). */
static uint8_t *ys, *us, *vs;
static uint16_t *rowsum;
static uint32_t yuv16[65536];
static int yuv16_format = -1;
/* A copied source frame for the video thread: [0] is filled by the core's callback, [1] converted. */
struct source { uint8_t *pixels; size_t capacity; unsigned w, h, bytes; enum retro_pixel_format format; };
static struct source video_in[2];
static pthread_t video_thread;
static pthread_mutex_t video_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t video_wake = PTHREAD_COND_INITIALIZER, video_done = PTHREAD_COND_INITIALIZER;
static bool video_threaded, video_queued, video_busy, video_quit;
static int video_failed;
static uint32_t shown_w, shown_h; /* the size the ring header announces */
/* Request flag (bit 31 of the first pad word): run this frame without a picture, to catch up. */
enum { SKIP_VIDEO = 0x80000000u };
static bool skip_video;

static void log_message(enum retro_log_level level, const char *format, ...)
{
    char line[512];
    va_list args;
    if (level < RETRO_LOG_WARN || !log_budget) return;
    va_start(args, format);
    int length = vsnprintf(line, sizeof(line), format, args);
    va_end(args);
    if (length <= 0) return;
    size_t size = (size_t)length < sizeof(line) ? (size_t)length : sizeof(line) - 1;
    if (size > log_budget) size = log_budget;
    log_budget -= size;
    fwrite(line, 1, size, stderr);
}

static bool environment(unsigned cmd, void *data)
{
    switch (cmd) {
    case RETRO_ENVIRONMENT_GET_CAN_DUPE:
    case RETRO_ENVIRONMENT_GET_INPUT_BITMASKS:
        if (data) *(bool *)data = true;
        return true;
    case RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE:
        *(bool *)data = false;
        return true;
    case RETRO_ENVIRONMENT_GET_VARIABLE: {
        struct retro_variable *variable = data;
        variable->value = NULL;
        if (!strcmp(variable->key, "gpsp_bios")) variable->value = "builtin";
        if (nds) {
            static const char *const options[][2] = {
                {"melonds_console_mode", "DS"}, {"melonds_boot_directly", "enabled"},
                {"melonds_screen_gap", "0"}, {"melonds_touch_mode", "Touch"},
                {"melonds_jit_enable", "enabled"}, {"melonds_jit_block_size", "32"},
                {"melonds_jit_branch_optimisations", "enabled"}, {"melonds_jit_literal_optimisations", "enabled"},
                {"melonds_jit_fast_memory", "enabled"}, {"melonds_threaded_renderer", "enabled"},
                {"melonds_randomize_mac_address", "disabled"}, {"melonds_audio_interpolation", "None"},
                {"melonds_use_fw_settings", "disabled"}, {"melonds_mic_input", "Blow Noise"},
            };
            for (size_t i = 0; i < sizeof(options) / sizeof(*options); i++)
                if (!strcmp(variable->key, options[i][0])) variable->value = options[i][1];
            if (!strcmp(variable->key, "melonds_screen_layout")) variable->value = nds_layout;
        }
        if (n64) {
            /* Software RDP (angrylion, threaded): no GPU needed. "auto" RSP runs the known
             * Nintendo microcodes high-level (far cheaper) and others on the cycle-level RSP. */
            static const char *const options[][2] = {
                {"parallel-n64-gfxplugin", "angrylion"}, {"parallel-n64-rspplugin", "auto"},
                {"parallel-n64-cpucore", "dynamic_recompiler_ari64"},
                {"parallel-n64-angrylion-multithread", "all threads"}, {"parallel-n64-angrylion-sync", "Low"},
                {"parallel-n64-angrylion-vioverlay", "Unfiltered"}, {"parallel-n64-angrylion-overscan", "disabled"},
                {"parallel-n64-angrylion-deinterlace", "bob"}, {"parallel-n64-dithering", "disabled"},
                {"parallel-n64-pak1", "memory"}, {"parallel-n64-pak2", "memory"},
                {"parallel-n64-enhanced-hle-audio", "disabled"},
            };
            for (size_t i = 0; i < sizeof(options) / sizeof(*options); i++)
                if (!strcmp(variable->key, options[i][0])) variable->value = options[i][1];
            if (!strcmp(variable->key, "parallel-n64-cpucore") && getenv("GS_N64_CPU")) {
                const char *cpu = getenv("GS_N64_CPU");
                if (!strcmp(cpu, "dynamic_recompiler") || !strcmp(cpu, "cached_interpreter")) variable->value = cpu;
            }
        }
        if (md_sms || md_gg) {
            /* BlastEm's crop is made for the Mega Drive picture (13/14 columns, 11/8 lines): a Master System
             * frame keeps 16-line borders above and below, and a Game Gear frame is never narrowed to the
             * 160 x 144 the handheld shows. Crop to the visible area (BlastEm draws 255 active Master System
             * columns, so one border column stays at the right). */
            static const char *const keys[4] = {"blastem_overscan_top", "blastem_overscan_bottom",
                                                "blastem_overscan_left", "blastem_overscan_right"};
            static const char *const sms[4] = {"27", "24", "13", "14"}, *const gg[4] = {"51", "99", "61", "62"};
            for (size_t i = 0; i < 4; i++)
                if (!strcmp(variable->key, keys[i])) variable->value = md_gg ? gg[i] : sms[i];
        }
        {
            /* 0.7.0 consoles. Anything not listed keeps the core's default. */
            static const char *const options[][3] = {
                /* Beetle SuperGrafx: System Card 3 for CDs, which stream from the disc (no image cache). */
                {"pcecd", "sgx_cdbios", "System Card 3"}, {"pcecd", "sgx_cdimagecache", "disabled"},
                {"pcecd", "sgx_detect_gexpress", "enabled"},
                {"lynx", "handy_rot", "Auto"},
                /* PokeMini: drawn 4 x (384 x 256) so its dot-matrix filter shows. */
                {"pokemini", "pokemini_video_scale", "4x"}, {"pokemini", "pokemini_lcdfilter", "dotmatrix"},
                {"pokemini", "pokemini_lcdmode", "analog"},
                /* Atari800: the machine follows the file (.a52 is a 5200); BASIC off so games start. */
                {"a5200", "atari800_system", "5200"}, {"a800", "atari800_system", "800XL (64K)"},
                {"a800", "atari800_internalbasic", "disabled"}, {"a800", "atari800_sioaccel", "enabled"},
                {"a800", "atari800_ntscpal", "NTSC"}, {"a5200", "atari800_ntscpal", "NTSC"},
                /* Geolith: memory card on; the CD system loads quicker with its speed hacks. */
                {"neogeo", "geolith_memcard", "on"}, {"neocd", "geolith_cd_system_type", "cdz"},
                {"neocd", "geolith_cd_speed_hack", "enabled"}, {"neocd", "geolith_cd_skip_loading", "enabled"},
            };
            for (size_t i = 0; i < sizeof(options) / sizeof(*options); i++)
                if (!strcmp(console, options[i][0]) && !strcmp(variable->key, options[i][1])) variable->value = options[i][2];
            /* Geolith's home console (AES) or arcade (MVS, Universe BIOS) set: the app picks it from the BIOS it has. */
            if (!strcmp(console, "neogeo") && !strcmp(variable->key, "geolith_system_type")) {
                const char *system = getenv("GS_NEOGEO_SYSTEM");
                if (system && (!strcmp(system, "aes") || !strcmp(system, "mvs") || !strcmp(system, "uni"))) variable->value = system;
            }
        }
        if (ps1) {
            if (!strcmp(variable->key, "pcsx_rearmed_bios")) variable->value = "HLE";
            if (!strcmp(variable->key, "pcsx_rearmed_memcard1")) variable->value = "libretro";
            if (!strcmp(variable->key, "pcsx_rearmed_memcard2")) variable->value = "none";
        }
        return variable->value != NULL;
    }
    case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT: {
        enum retro_pixel_format value = *(enum retro_pixel_format *)data;
        if (value != RETRO_PIXEL_FORMAT_XRGB8888 &&
            value != RETRO_PIXEL_FORMAT_RGB565 && value != RETRO_PIXEL_FORMAT_0RGB1555) return false;
        format = value;
        return true;
    }
    case RETRO_ENVIRONMENT_GET_SYSTEM_DIRECTORY:
    case RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY:
        if (nds) {
            /* The app's own folders: optional BIOS files, and the cartridge saves the core writes. */
            *(const char **)data = cmd == RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY ? save_dir : system_dir;
            return true;
        }
        if (dirs_from_env) {
            const char *dir = cmd == RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY ? save_dir : system_dir;
            *(const char **)data = dir ? dir : "/dev/null";
            return true;
        }
        if (!ngp && !ps1 && !n64) return false;
        /* Block core-managed files. PS1 uses HLE and the frontend memory card. */
        *(const char **)data = "/dev/null";
        return true;
    case RETRO_ENVIRONMENT_GET_AUDIO_VIDEO_ENABLE:
        /* Bit 0 video, bit 1 audio: a catch-up frame needs no picture, but all of its sound. */
        if (data) *(int *)data = skip_video ? 2 : 3;
        return true;
    case RETRO_ENVIRONMENT_GET_LOG_INTERFACE:
        /* 0.7.0 consoles only: Handy reads the callback without checking the answer. */
        if (!dirs_from_env) return false;
        ((struct retro_log_callback *)data)->log = log_message;
        return true;
    case RETRO_ENVIRONMENT_GET_GAME_INFO_EXT:
        if (!content.data) return false;
        *(const struct retro_game_info_ext **)data = &content;
        return true;
    case RETRO_ENVIRONMENT_SET_CONTENT_INFO_OVERRIDE:
    case RETRO_ENVIRONMENT_SET_INPUT_DESCRIPTORS:
    case RETRO_ENVIRONMENT_SET_CONTROLLER_INFO:
    case RETRO_ENVIRONMENT_SET_GEOMETRY:
        return true;
    default:
        return false;
    }
}

/* Full-range BT.601 as Y | U << 8 | V << 16. Pure red and pure blue reach 256 in V or U: clamp. */
static inline uint32_t yuv(int r, int g, int b)
{
    int y = (19595 * r + 38470 * g + 7471 * b + 32768) >> 16;
    int u = (-11059 * r - 21709 * g + 32768 * b + 8421376) >> 16;
    int v = (32768 * r - 27439 * g - 5329 * b + 8421376) >> 16;
    return (uint32_t)y | (uint32_t)(u > 255 ? 255 : u) << 8 | (uint32_t)(v > 255 ? 255 : v) << 16;
}

static inline void rgb16(unsigned p, unsigned rgb565, int *r, int *g, int *b)
{
    *r = (int)(((p >> (10 + rgb565)) & 31) * 255 / 31);
    *g = (int)(((p >> 5) & (rgb565 ? 63 : 31)) * 255 / (rgb565 ? 63 : 31));
    *b = (int)((p & 31) * 255 / 31);
}

/* Largest whole-number enlargement within 1536 x 768 (and the renderer's sides). */
static unsigned video_scale(unsigned w, unsigned h)
{
    unsigned s = 4;
    while (s > 1 && (w * s > 1536 || h * s > 768)) s--;
    return s;
}

static int video_reserve(size_t frame)
{
    size_t need = VIDEO_HEADER + VIDEO_SLOTS * frame;
    if (need <= video_size) return 0;
    if (video_map) munmap(video_map, video_size);
    video_map = NULL;
    /* Grow only: the renderer reads with pread, so a longer file is always safe. */
    if (ftruncate(video_fd, (off_t)need) < 0) return -1;
    void *map = mmap(NULL, need, PROT_READ | PROT_WRITE, MAP_SHARED, video_fd, 0);
    if (map == MAP_FAILED) return -1;
    video_map = map;
    video_size = need;
    return 0;
}

/* One row enlarged s times, the last pixel repeated into an odd extra column. */
static void widen(uint8_t *out, const uint8_t *src, unsigned w, unsigned s, unsigned W)
{
    unsigned x = 0;
    switch (s) {
    case 1: memcpy(out, src, w); break;
    case 2: for (; x < w; x++) out[2 * x] = out[2 * x + 1] = src[x]; break;
    case 3:
#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
        /* Four pixels as three words: aaab bbcc cddd. */
        for (; x + 4 <= w; x += 4) {
            uint32_t a = src[x], b = src[x + 1], c = src[x + 2], d = src[x + 3];
            uint32_t words[3] = {a * 0x010101u | b << 24, b * 0x0101u | c * 0x01010000u, c | d * 0x01010100u};
            memcpy(out + 3 * x, words, 12);
        }
#endif
        for (; x < w; x++) out[3 * x] = out[3 * x + 1] = out[3 * x + 2] = src[x];
        break;
    default:
        for (; x < w; x++) {
            uint32_t four = src[x] * 0x01010101u;
            memcpy(out + 4 * x, &four, 4);
        }
    }
    for (x = w * s; x < W; x++) out[x] = src[w - 1];
}

/* Full-range BT.601 I420, chroma averaged over each 2 x 2 block of the enlarged picture,
 * into the next slot of the ring. Tables instead of divisions: every pixel costs a few loads. */
static int video_convert(const uint8_t *data, unsigned w, unsigned h, size_t pitch, unsigned bytes,
                         enum retro_pixel_format pixel_format)
{
    unsigned s = video_scale(w, h);
    unsigned W = (w * s + 1) & ~1u, H = (h * s + 1) & ~1u, CW = W / 2, CH = H / 2;
    size_t ysz = (size_t)W * H, csz = (size_t)CW * CH, frame = ysz + 2 * csz;
    if (video_reserve(frame) < 0) return -1;
    if (bytes == 2 && yuv16_format != (int)pixel_format) {
        unsigned rgb565 = pixel_format == RETRO_PIXEL_FORMAT_RGB565;
        for (unsigned p = 0; p < 65536; p++) {
            int r, g, b;
            rgb16(p, rgb565, &r, &g, &b);
            yuv16[p] = yuv(r, g, b);
        }
        yuv16_format = (int)pixel_format;
    }
    uint32_t last = 0, lastc = yuv(0, 0, 0);
    for (unsigned y = 0; y < h; y++) {
        const uint8_t *row = data + pitch * y;
        uint8_t *py = ys + (size_t)y * w, *pu = us + (size_t)y * w, *pv = vs + (size_t)y * w;
        for (unsigned x = 0; x < w; x++) {
            uint32_t c;
            if (bytes == 4) {
                /* Runs of one colour are the rule in these pictures: convert each run once. */
                uint32_t p = row[x * 4] | (uint32_t)row[x * 4 + 1] << 8 | (uint32_t)row[x * 4 + 2] << 16;
                if (p != last) { last = p; lastc = yuv(row[x * 4 + 2], row[x * 4 + 1], row[x * 4]); }
                c = lastc;
            } else c = yuv16[row[x * 2] | (unsigned)row[x * 2 + 1] << 8];
            py[x] = (uint8_t)c; pu[x] = (uint8_t)(c >> 8); pv[x] = (uint8_t)(c >> 16);
        }
    }
    uint32_t slot = (video_slot + 1) % VIDEO_SLOTS;
    uint8_t *Y = video_map + VIDEO_HEADER + (size_t)slot * frame, *U = Y + ysz, *V = U + csz;
    for (unsigned sy = 0; sy < h; sy++) {
        uint8_t *first = Y + (size_t)sy * s * W;
        widen(first, ys + (size_t)sy * w, w, s, W);
        for (unsigned k = 1; k < s; k++) memcpy(first + (size_t)k * W, first, W);
    }
    for (unsigned oy = h * s; oy < H; oy++) memcpy(Y + (size_t)oy * W, Y + (size_t)(oy - 1) * W, W);
    if (!(s & 1)) {
        /* Even enlargement: every 2 x 2 block lies inside one source pixel. */
        for (unsigned cy = 0; cy < CH; cy++) {
            size_t from = (size_t)(cy / (s / 2)) * w, to = (size_t)cy * CW;
            widen(U + to, us + from, w, s / 2, CW);
            widen(V + to, vs + from, w, s / 2, CW);
        }
    } else {
        /* Odd enlargement: the source columns and rows each block covers, from tables. */
        uint16_t x0[VIDEO_MAX_SIDE / 2], x1[VIDEO_MAX_SIDE / 2];
        for (unsigned cx = 0, a = 0, k = 0; cx < CW; cx++) {
            x0[cx] = (uint16_t)(a < w ? a : w - 1);
            if (++k == s) { k = 0; a++; }
            x1[cx] = (uint16_t)(a < w ? a : w - 1);
            if (++k == s) { k = 0; a++; }
        }
        for (unsigned cy = 0; cy < CH; cy++) {
            unsigned y0 = (2 * cy) / s, y1 = (2 * cy + 1) / s;
            if (y0 >= h) y0 = h - 1;
            if (y1 >= h) y1 = h - 1;
            for (int plane = 0; plane < 2; plane++) {
                const uint8_t *src = plane ? vs : us, *r0 = src + (size_t)y0 * w, *r1 = src + (size_t)y1 * w;
                uint8_t *out = (plane ? V : U) + (size_t)cy * CW;
                unsigned cx = 0;
                if (s == 3) {
                    /* Three blocks cover two source pixels a, b: a a | a b | b b. */
                    for (unsigned x = 0; x + 1 < w && cx + 3 <= CW; x += 2, cx += 3) {
                        unsigned a = r0[x] + r1[x], b = r0[x + 1] + r1[x + 1];
                        out[cx] = (uint8_t)((2 * a + 2) >> 2);
                        out[cx + 1] = (uint8_t)((a + b + 2) >> 2);
                        out[cx + 2] = (uint8_t)((2 * b + 2) >> 2);
                    }
                }
                if (cx < CW) {
                    for (unsigned x = 0; x < w; x++) rowsum[x] = (uint16_t)(r0[x] + r1[x]);
                    for (; cx < CW; cx++) out[cx] = (uint8_t)((rowsum[x0[cx]] + rowsum[x1[cx]] + 2) >> 2);
                }
            }
        }
    }
    uint32_t *head = (uint32_t *)video_map;
    head[0] = 0x4656474d; head[1] = 1; head[2] = W; head[3] = H;
    head[6] = VIDEO_SLOTS; head[7] = 0; head[8] = 1; head[9] = 0;
    /* The renderer reads the header, then the slot: publish the slot, then the sequence. */
    __atomic_store_n(&head[5], slot, __ATOMIC_RELEASE);
    __atomic_store_n(&head[4], ++video_seq, __ATOMIC_RELEASE);
    video_slot = slot;
    return 0;
}

/* The video thread converts the newest queued frame while the core already runs the next one. */
static void *video_main(void *unused)
{
    (void)unused;
    pthread_mutex_lock(&video_lock);
    for (;;) {
        while (!video_queued && !video_quit) pthread_cond_wait(&video_wake, &video_lock);
        if (!video_queued) break;
        struct source next = video_in[0];
        video_in[0] = video_in[1];
        video_in[1] = next;
        video_queued = false;
        video_busy = true;
        pthread_mutex_unlock(&video_lock);
        int result = video_convert(next.pixels, next.w, next.h, (size_t)next.w * next.bytes, next.bytes, next.format);
        pthread_mutex_lock(&video_lock);
        video_busy = false;
        if (result < 0) __atomic_store_n(&video_failed, 1, __ATOMIC_RELEASE);
        pthread_cond_broadcast(&video_done);
    }
    pthread_mutex_unlock(&video_lock);
    return NULL;
}

/* Until every queued frame is in the ring (a new size must be there before the app announces it). */
static void video_flush(void)
{
    if (!video_threaded) return;
    pthread_mutex_lock(&video_lock);
    while (video_queued || video_busy) pthread_cond_wait(&video_done, &video_lock);
    pthread_mutex_unlock(&video_lock);
}

static void video_direct(const void *data, unsigned w, unsigned h, size_t pitch, unsigned bytes)
{
    unsigned s = video_scale(w, h);
    unsigned W = (w * s + 1) & ~1u, H = (h * s + 1) & ~1u;
    if (W < 16 || H < 16 || W > VIDEO_MAX_SIDE || H > VIDEO_MAX_SIDE || w > VIDEO_MAX_SOURCE || h > VIDEO_MAX_SOURCE) {
        frame_error = 1;
        return;
    }
    out_w = W;
    out_h = H;
    if (!video_threaded) {
        if (video_convert(data, w, h, pitch, bytes, format) < 0) frame_error = 1;
        return;
    }
    /* The core's buffer is only valid during this call: copy it (an unconverted older one is dropped). */
    size_t line = (size_t)w * bytes, need = line * h;
    pthread_mutex_lock(&video_lock);
    struct source *in = &video_in[0];
    if (in->capacity < need) {
        free(in->pixels);
        in->pixels = malloc(need);
        in->capacity = in->pixels ? need : 0;
    }
    if (!in->pixels) frame_error = 1;
    else {
        for (unsigned y = 0; y < h; y++) memcpy(in->pixels + line * y, (const uint8_t *)data + pitch * y, line);
        in->w = w; in->h = h; in->bytes = bytes; in->format = format;
        video_queued = true;
        pthread_cond_signal(&video_wake);
    }
    pthread_mutex_unlock(&video_lock);
}

static void video(const void *data, unsigned w, unsigned h, size_t pitch)
{
    unsigned bytes = format == RETRO_PIXEL_FORMAT_XRGB8888 ? 4 : 2;
    if (!data || skip_video) return; /* Repeat the last frame, or none is wanted. */
    unsigned max_w = nds ? 1024 : MAX_WIDTH, max_h = nds ? 1024 : MAX_HEIGHT;
    if (!w || !h || w > max_w || h > max_h || pitch < w * bytes) {
        frame_error = 1;
        return;
    }
    if (video_fd >= 0) {
        video_direct(data, w, h, pitch, bytes);
        return;
    }
    if (w > MAX_WIDTH || h > MAX_HEIGHT) { frame_error = 1; return; }
    width = w;
    height = h;
    unsigned rgb565 = format == RETRO_PIXEL_FORMAT_RGB565;
    for (unsigned y = 0; y < h; y++) {
        const uint8_t *row = (const uint8_t *)data + pitch * y;
        uint8_t *out = picture + y * w * 4;
        for (unsigned x = 0; x < w; x++, out += 4) {
            if (bytes == 4) {
                out[0] = row[x * 4 + 2];
                out[1] = row[x * 4 + 1];
                out[2] = row[x * 4];
            } else {
                int r, g, b;
                rgb16(row[x * 2] | ((unsigned)row[x * 2 + 1] << 8), rgb565, &r, &g, &b);
                out[0] = (uint8_t)r; out[1] = (uint8_t)g; out[2] = (uint8_t)b;
            }
            out[3] = 255;
        }
    }
}

static size_t audio_batch(const int16_t *data, size_t count)
{
    if (decimate > 1) {
        for (size_t i = 0; i < count; i++) {
            decimate_sum[0] += data[i * 2];
            decimate_sum[1] += data[i * 2 + 1];
            if (++decimated < decimate) continue;
            if (samples < MAX_AUDIO) {
                pcm[samples * 2] = (int16_t)(decimate_sum[0] / (int32_t)decimate);
                pcm[samples * 2 + 1] = (int16_t)(decimate_sum[1] / (int32_t)decimate);
                samples++;
            }
            decimate_sum[0] = decimate_sum[1] = 0;
            decimated = 0;
        }
        return count;
    }
    size_t accepted = count < MAX_AUDIO - samples ? count : MAX_AUDIO - samples;
    memcpy(pcm + samples * 2, data, accepted * 2 * sizeof(*data));
    samples += accepted;
    return count;
}

static void audio_sample(int16_t left, int16_t right)
{
    int16_t pair[2] = {left, right};
    audio_batch(pair, 1);
}

static void poll_input(void) {}

static int16_t input_state(unsigned port, unsigned device, unsigned index, unsigned id)
{
    if (device == RETRO_DEVICE_POINTER && nds && port == 0 && index == 0) {
        if (id == RETRO_DEVICE_ID_POINTER_X) return pointer_x;
        if (id == RETRO_DEVICE_ID_POINTER_Y) return pointer_y;
        if (id == RETRO_DEVICE_ID_POINTER_PRESSED) return (int16_t)(pointer_down & 1);
        return 0;
    }
    if (device == RETRO_DEVICE_ANALOG && n64 && port < 2 && index < 2 && id < 2) return analog[port][index * 2 + id];
    if (port >= 2 || device != RETRO_DEVICE_JOYPAD || index != 0) return 0;
    if (id == RETRO_DEVICE_ID_JOYPAD_MASK) return (int16_t)input[port];
    return id < 16 && ((input[port] >> id) & 1);
}

static void *load_core(const char *id)
{
    char file[4096];
    const char *leaf = NULL;
    for (size_t i = 0; i < sizeof(cores) / sizeof(*cores); i++)
        if (!strcmp(cores[i].id, id)) leaf = cores[i].file;
    if (!leaf) return NULL;
    ssize_t len = readlink("/proc/self/exe", file, sizeof(file) - 1);
    if (len < 0 || (size_t)len == sizeof(file) - 1) return NULL;
    file[len] = '\0';
    char *slash = strrchr(file, '/');
    if (!slash || strlen(leaf) >= sizeof(file) - (size_t)(slash + 1 - file)) return NULL;
    strcpy(slash + 1, leaf);
    return dlopen(file, RTLD_NOW | RTLD_LOCAL);
}

static int send_packet(const uint32_t *header, size_t words, size_t pixels_size, const void *save, size_t save_size)
{
    if (fwrite(header, 4, words, protocol) != words) return -1;
    if (pixels_size && fwrite(picture, 1, pixels_size, protocol) != pixels_size) return -1;
    if (samples && fwrite(pcm, 4, samples, protocol) != samples) return -1;
    if (save_size && fwrite(save, 1, save_size, protocol) != save_size) return -1;
    return fflush(protocol);
}

/* gpSP streams cartridge pages. Keep its file path backed by a private,
 * already unlinked file so quitting or killing the helper leaves no ROM file. */
static int rom_file(const uint8_t *rom, size_t size, char *path, size_t capacity)
{
    int fd = -1;
#ifdef SYS_memfd_create
    fd = syscall(SYS_memfd_create, "gamestation-cart", 0);
#endif
    if (fd < 0) {
        char tmp[] = "/tmp/mgu-retro-XXXXXX";
        fd = mkstemp(tmp);
        if (fd >= 0 && unlink(tmp) < 0) { close(fd); return -1; }
    }
    if (fd < 0) return -1;
    for (size_t written = 0; written < size;) {
        ssize_t count = write(fd, rom + written, size - written);
        if (count <= 0) { close(fd); return -1; }
        written += (size_t)count;
    }
    snprintf(path, capacity, "/proc/self/fd/%d", fd);
    return fd;
}

int main(int argc, char **argv)
{
    // The app asks what this worker understands (component.json is not installed with it). Workers before
    // 0.6.1 exit 2 without output here.
    if (argc == 2 && !strcmp(argv[1], "--capabilities")) {
        puts("skip-video md-sms-gg consoles-0.7");
        return 0;
    }
    if (argc != 3 && argc != 4) return 2;
    int output = dup(STDOUT_FILENO);
    if (output < 0 || dup2(STDERR_FILENO, STDOUT_FILENO) < 0) return 2;
    protocol = fdopen(output, "wb");
    if (!protocol) return 2;
    ngp = !strcmp(argv[1], "ngp");
    ps1 = !strcmp(argv[1], "ps1");
    nds = !strcmp(argv[1], "nds");
    n64 = !strcmp(argv[1], "n64");
    console = argv[1];
    bool by_path = false, mapped = nds || n64;
    const char *extensions = NULL;
    for (size_t i = 0; i < sizeof(by_file) / sizeof(*by_file); i++)
        if (!strcmp(console, by_file[i].id)) { by_path = true; extensions = by_file[i].extensions; }
    for (size_t i = 0; i < sizeof(own_dirs) / sizeof(*own_dirs); i++)
        if (!strcmp(console, own_dirs[i])) dirs_from_env = true;
    bool own_saves = false;
    for (size_t i = 0; i < sizeof(core_saves) / sizeof(*core_saves); i++)
        if (!strcmp(console, core_saves[i])) own_saves = true;
    const char *base = strrchr(argv[2], '/');
    if (by_path ? argv[2][0] != '/' : base != NULL) return 2;
    base = base ? base + 1 : argv[2];
    const char *ext = strrchr(base, '.');
    if (!ext || strchr(base, '\\')) return 2;
    if (extensions) {
        /* The name's extension must be one of the console's (".chd.iso" lists .chd and .iso). */
        size_t length = strlen(ext);
        bool known = false;
        for (const char *at = extensions; *at; ) {
            const char *next = strchr(at + 1, '.');
            size_t item = next ? (size_t)(next - at) : strlen(at);
            if (item == length && !strncasecmp(at, ext, length)) known = true;
            at += item;
        }
        if (!known) return 2;
    }
    if (dirs_from_env) {
        const char *dir = getenv("GS_SYSTEM_DIR");
        if (dir && dir[0] == '/') system_dir = dir;
        dir = getenv("GS_SAVE_DIR");
        if (dir && dir[0] == '/') save_dir = dir;
    }
    if (nds) {
        if (strcasecmp(ext, ".nds")) return 2;
        save_dir = getenv("GS_SAVE_DIR");
        system_dir = getenv("GS_SYSTEM_DIR");
        const char *layout = getenv("GS_NDS_LAYOUT");
        if (!save_dir || save_dir[0] != '/' || !system_dir || system_dir[0] != '/') return 2;
        if (layout && (!strcmp(layout, "Left/Right") || !strcmp(layout, "Top/Bottom"))) nds_layout = layout;
    }
    if (n64 && strcasecmp(ext, ".z64") && strcasecmp(ext, ".n64") && strcasecmp(ext, ".v64")) return 2;
    if (!strcmp(argv[1], "md")) {
        md_sms = !strcasecmp(ext, ".sms");
        md_gg = !strcasecmp(ext, ".gg");
    }
    if (argc == 4) {
        static const char prefix[] = "/dev/shm/mgu-video-";
        const char *leaf = argv[3] + sizeof(prefix) - 1;
        if (strncmp(argv[3], prefix, sizeof(prefix) - 1) || !*leaf || *leaf == '.' || strlen(leaf) > 64) return 2;
        for (const char *c = leaf; *c; c++)
            if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9') ||
                  *c == '-' || *c == '_' || *c == '.')) return 2;
        video_fd = open(argv[3], O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0644);
        size_t plane = (size_t)VIDEO_MAX_SOURCE * VIDEO_MAX_SOURCE;
        ys = malloc(plane); us = malloc(plane); vs = malloc(plane);
        rowsum = malloc(VIDEO_MAX_SOURCE * sizeof(*rowsum));
        if (video_fd < 0 || !ys || !us || !vs || !rowsum) {
            fprintf(stderr, "Could not create the video frame file\n");
            return 2;
        }
        /* GS_VIDEO_THREAD=0 converts on the core's thread, as before 0.6.0. */
        const char *thread = getenv("GS_VIDEO_THREAD");
        video_threaded = !(thread && !strcmp(thread, "0")) && !pthread_create(&video_thread, NULL, video_main, NULL);
    }
    void *core = load_core(argv[1]);
    if (!core) {
        const char *error = dlerror();
        fprintf(stderr, "Could not load retro core%s%s\n", error ? ": " : "", error ? error : "");
        return 2;
    }
#define IMPORT(kind, name, args) \
    kind (*name) args; do { \
        void *symbol = dlsym(core, #name); \
        if (!symbol) { fprintf(stderr, "Missing " #name "\n"); return 2; } \
        memcpy(&name, &symbol, sizeof(name)); \
    } while (0)
    IMPORT(unsigned, retro_api_version, (void));
    IMPORT(void, retro_set_environment, (retro_environment_t));
    IMPORT(void, retro_set_video_refresh, (retro_video_refresh_t));
    IMPORT(void, retro_set_audio_sample, (retro_audio_sample_t));
    IMPORT(void, retro_set_audio_sample_batch, (retro_audio_sample_batch_t));
    IMPORT(void, retro_set_input_poll, (retro_input_poll_t));
    IMPORT(void, retro_set_input_state, (retro_input_state_t));
    IMPORT(void, retro_init, (void));
    IMPORT(void, retro_deinit, (void));
    IMPORT(bool, retro_load_game, (const struct retro_game_info *));
    IMPORT(void, retro_get_system_av_info, (struct retro_system_av_info *));
    IMPORT(size_t, retro_get_memory_size, (unsigned));
    IMPORT(void *, retro_get_memory_data, (unsigned));
    IMPORT(void, retro_run, (void));
    IMPORT(void, retro_unload_game, (void));
#undef IMPORT

    uint32_t sizes[2];
    if (retro_api_version() != RETRO_API_VERSION || fread(sizes, 4, 2, stdin) != 2 ||
        (by_path ? sizes[0] != 0 : !sizes[0] || sizes[0] > MAX_ROM) || sizes[1] > MAX_SAVE) return 2;
    uint8_t *rom = by_path ? NULL : malloc(sizes[0]), *before = malloc(MAX_SAVE);
    if ((!by_path && (!rom || fread(rom, 1, sizes[0], stdin) != sizes[0])) || !before ||
        fread(before, 1, sizes[1], stdin) != sizes[1]) return 2;
    size_t rom_size = sizes[0];
    if (mapped) {
        /* Map the cartridge read-only instead of piping a copy of up to 512 MiB. */
        int fd = open(argv[2], O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
        struct stat st;
        if (fd < 0 || fstat(fd, &st) < 0 || !S_ISREG(st.st_mode) || st.st_size < 0x200 ||
            (size_t)st.st_size > (n64 ? MAX_N64_ROM : MAX_NDS_ROM)) return 2;
        void *map = mmap(NULL, (size_t)st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
        close(fd);
        if (map == MAP_FAILED) return 2;
        rom = map;
        rom_size = (size_t)st.st_size;
    }
    char stem[121];
    size_t stem_length = (size_t)(ext - base);
    if (!stem_length || stem_length >= sizeof(stem)) return 2;
    memcpy(stem, base, stem_length);
    stem[stem_length] = '\0';
    content.full_path = argv[2];
    content.name = stem;
    content.ext = ext + 1;
    content.data = rom;
    content.size = rom_size;
    content.persistent_data = true;
    char filename[64];
    int cart = -1;
    if (!strcmp(argv[1], "gba")) {
        cart = rom_file(rom, sizes[0], filename, sizeof(filename));
        if (cart < 0) { fprintf(stderr, "Could not prepare cartridge file\n"); return 2; }
    }
    const struct retro_game_info game = {.path = cart >= 0 ? filename : argv[2], .data = rom, .size = rom_size};
    retro_set_environment(environment);
    retro_set_video_refresh(video);
    retro_set_audio_sample(audio_sample);
    retro_set_audio_sample_batch(audio_batch);
    retro_set_input_poll(poll_input);
    retro_set_input_state(input_state);
    retro_init();
    if (!retro_load_game(&game)) {
        fprintf(stderr, "Retro core rejected the game image\n");
        return 2;
    }
    struct retro_system_av_info info = {0};
    retro_get_system_av_info(&info);
    /* Above 96 kHz the samples are averaged down to at most 64 kHz (no core before 0.7.0 goes that high). */
    if (info.timing.sample_rate > 96000 && info.timing.sample_rate <= 400000)
        decimate = (unsigned)((info.timing.sample_rate + 63999) / 64000);
    double rate = info.timing.sample_rate / decimate;
    if (!(info.timing.fps >= 10 && info.timing.fps <= 100) || !(rate >= 8000 && rate <= 192000)) {
        fprintf(stderr, "Unsupported core timing\n");
        return 2;
    }
    size_t save_size = retro_get_memory_size(RETRO_MEMORY_SAVE_RAM);
    void *save = retro_get_memory_data(RETRO_MEMORY_SAVE_RAM);
    if (!save || save_size > MAX_SAVE || own_saves) save_size = 0;
    if (!strcmp(argv[1], "nes")) {
        if (sizes[0] < 16) return 2;
        /* Share the legacy 8 KiB iNES battery file only if the core exposes that exact layout. */
        size_t expected = (rom[6] & 2) ? 8192 : 0;
        if (save_size != expected || (sizes[1] && sizes[1] != expected)) {
            fprintf(stderr, "NES core has an incompatible battery RAM layout\n");
            return 2;
        }
    }
    bool have_save = save_size && save_size == sizes[1];
    if (have_save) memcpy(save, before, save_size);
    uint32_t ready[6] = {1, (uint32_t)(info.timing.fps * 1000 + 0.5),
                         (uint32_t)(rate + 0.5), 0, 0, 0};
    width = height = samples = 0;
    if (send_packet(ready, 6, 0, NULL, 0) < 0) return 1;
    for (;;) {
        if (fread(input, 4, 2, stdin) != 2) break;
        skip_video = (input[0] & SKIP_VIDEO) != 0;
        input[0] &= ~SKIP_VIDEO;
        if (nds) {
            /* nds requests carry the touch screen: i16 x, i16 y, u32 flags (bit 0 pressed). */
            int16_t at[2];
            if (fread(at, 2, 2, stdin) != 2 || fread(&pointer_down, 4, 1, stdin) != 1) break;
            pointer_x = at[0];
            pointer_y = at[1];
        }
        if (n64 && fread(analog, 2, 8, stdin) != 8) break;
        samples = 0;
        retro_run();
        /* A picture of a new size must be in the ring before the app announces that size. */
        if (video_fd >= 0 && (out_w != shown_w || out_h != shown_h)) {
            video_flush();
            shown_w = out_w;
            shown_h = out_h;
        }
        if (frame_error || __atomic_load_n(&video_failed, __ATOMIC_ACQUIRE)) {
            fprintf(stderr, "Invalid retro video frame\n");
            return 2;
        }
        bool changed = save_size && (!have_save || memcmp(save, before, save_size));
        /* type 3: the picture went to the video file (out_w x out_h), none follows.
         * A frame run without a picture (skip flag) reports 0 x 0. */
        uint32_t w = skip_video ? 0 : video_fd >= 0 ? out_w : width, h = skip_video ? 0 : video_fd >= 0 ? out_h : height;
        uint32_t frame[6] = {video_fd >= 0 ? 3 : 2, w, h, (uint32_t)samples, changed ? (uint32_t)save_size : 0, 0};
        size_t pixels_size = video_fd >= 0 ? 0 : (size_t)w * h * 4;
        if (send_packet(frame, 6, pixels_size, save, frame[4]) < 0) return 1;
        if (changed) { memcpy(before, save, save_size); have_save = true; }
    }
    if (video_threaded) {
        pthread_mutex_lock(&video_lock);
        video_quit = true;
        pthread_cond_signal(&video_wake);
        pthread_mutex_unlock(&video_lock);
        pthread_join(video_thread, NULL);
    }
    retro_unload_game();
    retro_deinit();
    if (mapped) munmap(rom, rom_size);
    else free(rom);
    if (video_fd >= 0) {
        unlink(argv[3]);
        close(video_fd);
    }
    free(before);
    dlclose(core);
    if (cart >= 0) close(cart);
    fclose(protocol);
    return 0;
}
