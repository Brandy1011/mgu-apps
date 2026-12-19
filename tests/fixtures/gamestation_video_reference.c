/* SPDX-License-Identifier: GPL-2.0-or-later */
/* tests/gamestation_retro_video.test.js: the worker's table-driven video_convert (0.6.0) against the
 * per-pixel algorithm it replaced (0.5.x, plus the U/V clamp), byte for byte, for many sizes and all three
 * pixel formats; then the time per frame of both. Built with -I native/gamestation-retro. */
#define main runner_main
#include "runner.c"
#undef main
#include <time.h>

static uint8_t rys[1 << 20], rus[1 << 20], rvs[1 << 20];
static void ref_rgb(const uint8_t *row, unsigned x, unsigned bytes, enum retro_pixel_format f, int *r, int *g, int *b)
{
    if (bytes == 4) { *r = row[x * 4 + 2]; *g = row[x * 4 + 1]; *b = row[x * 4]; return; }
    unsigned p = row[x * 2] | ((unsigned)row[x * 2 + 1] << 8);
    unsigned rgb565 = f == RETRO_PIXEL_FORMAT_RGB565;
    *r = (int)(((p >> (10 + rgb565)) & 31) * 255 / 31);
    *g = (int)(((p >> 5) & (rgb565 ? 63 : 31)) * 255 / (rgb565 ? 63 : 31));
    *b = (int)((p & 31) * 255 / 31);
}
static void ref_convert(const uint8_t *data, unsigned w, unsigned h, size_t pitch, unsigned bytes, enum retro_pixel_format f, uint8_t *Y)
{
    unsigned s = video_scale(w, h);
    unsigned W = (w * s + 1) & ~1u, H = (h * s + 1) & ~1u;
    size_t ysz = (size_t)W * H, csz = (size_t)(W / 2) * (H / 2);
    for (unsigned y = 0; y < h; y++) {
        const uint8_t *row = data + pitch * y;
        for (unsigned x = 0; x < w; x++) {
            int r, g, b; ref_rgb(row, x, bytes, f, &r, &g, &b);
            size_t i = (size_t)y * w + x;
            int u = (-11059 * r - 21709 * g + 32768 * b + 8421376) >> 16, v = (32768 * r - 27439 * g - 5329 * b + 8421376) >> 16;
            if (u > 255) u = 255; /* 0.6.0: pure blue / red reached 256 */
            if (v > 255) v = 255;
            rys[i] = (uint8_t)((19595 * r + 38470 * g + 7471 * b + 32768) >> 16);
            rus[i] = (uint8_t)u; rvs[i] = (uint8_t)v;
        }
    }
    uint8_t *U = Y + ysz, *V = U + csz;
    for (unsigned oy = 0; oy < H; oy++) {
        unsigned sy = oy / s < h ? oy / s : h - 1;
        for (unsigned ox = 0; ox < W; ox++) Y[(size_t)oy * W + ox] = rys[(size_t)sy * w + (ox / s < w ? ox / s : w - 1)];
    }
    for (unsigned cy = 0; cy < H / 2; cy++) {
        unsigned y0 = (2 * cy) / s, y1 = (2 * cy + 1) / s;
        if (y0 >= h) y0 = h - 1;
        if (y1 >= h) y1 = h - 1;
        for (unsigned cx = 0; cx < W / 2; cx++) {
            unsigned x0 = (2 * cx) / s, x1 = (2 * cx + 1) / s;
            if (x0 >= w) x0 = w - 1;
            if (x1 >= w) x1 = w - 1;
            size_t a = (size_t)y0 * w + x0, b = (size_t)y0 * w + x1, c = (size_t)y1 * w + x0, d = (size_t)y1 * w + x1;
            U[(size_t)cy * (W / 2) + cx] = (uint8_t)((rus[a] + rus[b] + rus[c] + rus[d] + 2) >> 2);
            V[(size_t)cy * (W / 2) + cx] = (uint8_t)((rvs[a] + rvs[b] + rvs[c] + rvs[d] + 2) >> 2);
        }
    }
}
static uint32_t rng = 12345;
static uint32_t rnd(void) { rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5; return rng; }
int main(void)
{
    char name[64]; snprintf(name, sizeof name, "/dev/shm/mgu-video-harness-%d", (int)getpid());
    video_fd = open(name, O_RDWR | O_CREAT | O_TRUNC, 0644); unlink(name);
    ys = malloc(1 << 20); us = malloc(1 << 20); vs = malloc(1 << 20); rowsum = malloc(2048);
    static uint8_t src[1024 * 1024 * 4 + 4096], ref[2048 * 2048 * 2];
    static const unsigned fixed[][2] = {{160, 144}, {256, 224}, {256, 192}, {320, 224}, {256, 240}, {240, 160}, {320, 240},
        {255, 224}, {257, 193}, {512, 192}, {256, 384}, {320, 237}, {1024, 768}, {1024, 1024}, {8, 8}, {9, 9}, {511, 255}, {768, 512}, {384, 288}};
    const enum retro_pixel_format fmts[3] = {RETRO_PIXEL_FORMAT_0RGB1555, RETRO_PIXEL_FORMAT_RGB565, RETRO_PIXEL_FORMAT_XRGB8888};
    unsigned cases = 0, bad = 0;
    for (unsigned t = 0; t < 600; t++) {
        unsigned w, h;
        if (t < sizeof fixed / sizeof *fixed * 3) { w = fixed[t / 3][0]; h = fixed[t / 3][1]; }
        else { w = 1 + rnd() % 1024; h = 1 + rnd() % 1024; }
        enum retro_pixel_format f = fmts[t % 3];
        unsigned bytes = f == RETRO_PIXEL_FORMAT_XRGB8888 ? 4 : 2;
        size_t pitch = (size_t)w * bytes + (rnd() % 3) * 16;
        for (size_t i = 0; i < pitch * h; i++) src[i] = (uint8_t)rnd();
        /* pure red, pure blue, white and black */
        for (unsigned k = 0; k < 64; k++) {
            unsigned x = rnd() % w, y = rnd() % h, which = rnd() % 4;
            uint8_t *p = src + pitch * y + x * bytes;
            if (bytes == 4) { p[0] = which == 1 || which == 2 ? 255 : 0; p[1] = which == 2 ? 255 : 0; p[2] = which == 0 || which == 2 ? 255 : 0; p[3] = 0; }
            else {
                unsigned rgb565 = f == RETRO_PIXEL_FORMAT_RGB565;
                unsigned v = which == 0 ? (31u << (10 + rgb565)) : which == 1 ? 31u : which == 2 ? 0xffffu : 0;
                p[0] = v & 255; p[1] = v >> 8;
            }
        }
        unsigned s = video_scale(w, h), W = (w * s + 1) & ~1u, H = (h * s + 1) & ~1u;
        if (W > 2048 || H > 2048) continue;
        size_t frame = (size_t)W * H + 2 * (size_t)(W / 2) * (H / 2);
        if (video_convert(src, w, h, pitch, bytes, f) < 0) { printf("convert failed\n"); return 1; }
        ref_convert(src, w, h, pitch, bytes, f, ref);
        const uint8_t *got = video_map + VIDEO_HEADER + (size_t)video_slot * frame;
        uint32_t *head = (uint32_t *)video_map;
        cases++;
        if (memcmp(got, ref, frame) || head[2] != W || head[3] != H) {
            size_t i = 0; while (i < frame && got[i] == ref[i]) i++;
            printf("MISMATCH %ux%u fmt %d s %u at %zu of %zu (%u vs %u)\n", w, h, f, s, i, frame, got[i], ref[i]); bad++;
        }
    }
    printf("%u cases, %u mismatches\n", cases, bad);
    /* timing: 256x224 RGB565, 320x224 XRGB8888, 160x144 RGB565 */
    static const struct { unsigned w, h; enum retro_pixel_format f; } bench[] = {
        {256, 224, RETRO_PIXEL_FORMAT_RGB565}, {320, 224, RETRO_PIXEL_FORMAT_XRGB8888}, {160, 144, RETRO_PIXEL_FORMAT_RGB565},
        {256, 192, RETRO_PIXEL_FORMAT_XRGB8888}, {320, 240, RETRO_PIXEL_FORMAT_XRGB8888}};
    for (unsigned b = 0; b < sizeof bench / sizeof *bench; b++) {
        unsigned bytes = bench[b].f == RETRO_PIXEL_FORMAT_XRGB8888 ? 4 : 2;
        for (size_t i = 0; i < (size_t)bench[b].w * bench[b].h * bytes; i++) src[i] = (uint8_t)(rnd() & 0x3f);
        struct timespec t0, t1;
        clock_gettime(CLOCK_MONOTONIC, &t0);
        for (int k = 0; k < 500; k++) video_convert(src, bench[b].w, bench[b].h, (size_t)bench[b].w * bytes, bytes, bench[b].f);
        clock_gettime(CLOCK_MONOTONIC, &t1);
        double nw = ((t1.tv_sec - t0.tv_sec) * 1e9 + (t1.tv_nsec - t0.tv_nsec)) / 500 / 1e6;
        clock_gettime(CLOCK_MONOTONIC, &t0);
        for (int k = 0; k < 100; k++) ref_convert(src, bench[b].w, bench[b].h, (size_t)bench[b].w * bytes, bytes, bench[b].f, ref);
        clock_gettime(CLOCK_MONOTONIC, &t1);
        double old = ((t1.tv_sec - t0.tv_sec) * 1e9 + (t1.tv_nsec - t0.tv_nsec)) / 100 / 1e6;
        printf("%ux%u fmt %d: new %.3f ms, old %.3f ms (x%.1f)\n", bench[b].w, bench[b].h, bench[b].f, nw, old, old / nw);
    }
    return bad != 0;
}
