/* libasound test double with a clock: the device plays 48 kHz * (1 + GS_MOCK_PPM / 1e6) frames a second once
 * its 3072-frame buffer was filled (start threshold), runs dry (-EPIPE until prepared) when nothing is left,
 * and appends every accepted frame to GS_MOCK_OUT. GS_MOCK_XRUN_FIRST: the first write needs recovery. */
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

static const unsigned long buffer = 3072, period = 768;
static double queued, last, rate = 48000.0;
static int running, xrun, xrun_first;
static long writes;
static FILE *out;

static double seconds(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (double)t.tv_sec + (double)t.tv_nsec / 1e9;
}

static void advance(void)
{
    double now = seconds();
    if (running) {
        queued -= (now - last) * rate;
        if (queued <= 0) { queued = 0; running = 0; xrun = 1; }
    }
    last = now;
}

int snd_pcm_open(void **pcm, const char *name, int stream, int mode)
{
    const char *ppm = getenv("GS_MOCK_PPM"), *file = getenv("GS_MOCK_OUT");
    (void)name; (void)stream; (void)mode;
    if (ppm) rate = 48000.0 * (1.0 + atof(ppm) / 1e6);
    if (file) out = fopen(file, "wb");
    xrun_first = getenv("GS_MOCK_XRUN_FIRST") != NULL;
    last = seconds();
    *pcm = &queued;
    return 0;
}

int snd_pcm_format_value(const char *name) { (void)name; return 2; }

int snd_pcm_set_params(void *pcm, int format, int access, unsigned channels, unsigned rate_hz,
                       int resample, unsigned latency)
{
    (void)pcm; (void)format; (void)access; (void)resample; (void)latency;
    return channels == 2 && rate_hz == 48000 ? 0 : -EINVAL;
}

int snd_pcm_get_params(void *pcm, unsigned long *buffer_size, unsigned long *period_size)
{
    (void)pcm;
    *buffer_size = buffer; *period_size = period;
    return 0;
}

int snd_pcm_delay(void *pcm, long *delay)
{
    (void)pcm;
    advance();
    if (xrun) return -EPIPE;
    *delay = (long)(queued + 0.5);
    return 0;
}

int snd_pcm_prepare(void *pcm) { (void)pcm; advance(); xrun = running = 0; queued = 0; return 0; }
int snd_pcm_drop(void *pcm) { (void)pcm; return 0; }
int snd_pcm_close(void *pcm) { (void)pcm; if (out) fclose(out); out = NULL; return 0; }
const char *snd_strerror(int error) { (void)error; return "mock PCM error"; }

long snd_pcm_writei(void *pcm, const void *frames, unsigned long count)
{
    unsigned long room;
    (void)pcm;
    advance();
    if (xrun_first && !writes++) { xrun = 1; return -EPIPE; }
    if (xrun) return -EPIPE;
    room = queued >= (double)buffer ? 0 : buffer - (unsigned long)(queued + 0.5);
    if (!room) return -EAGAIN;
    if (count > room) count = room;
    if (out) fwrite(frames, 4, count, out);
    queued += (double)count;
    if (!running && queued >= (double)buffer) running = 1;
    return (long)count;
}
