/* SPDX-License-Identifier: GPL-2.0-only */
/*
 * mgu-gamestation-audio: 48 kHz stereo S16_LE on stdin -> one SmartX endpoint through the head unit's
 * libasound.so.2 (loaded at run time). JSON status lines on stdout, errors on stderr.
 *
 * 0.4.0 puts an elastic queue in front of the device, as emulator front ends do (RetroArch's dynamic rate
 * control): playback starts once about 96 ms are queued; a gap in the input plays silence instead of letting
 * the device run dry (no underrun, no reopen); a small resampling correction (at most 0.3 %, about 5 cents)
 * keeps the queue near its target although the app's clock and the car's audio clock differ; a burst beyond
 * the ceiling drops the oldest samples. Every jump is smoothed over 4 ms. The process ends on EOF, SIGTERM
 * or 30 s without input (GameStation closes it itself after a pause).
 */
#define _POSIX_C_SOURCE 200809L
#include <ctype.h>
#include <dlfcn.h>
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

enum {
    RATE = 48000, CHANNELS = 2, FRAME_BYTES = 4,
    BUFFER_US = 64000, MAX_DEVICE_FRAMES = RATE * 120 / 1000,
    QUEUE_FRAMES = RATE / 2,                /* input queue: 500 ms */
    TARGET_FRAMES = RATE * 96 / 1000,       /* queue + device while playing */
    CEILING_FRAMES = RATE * 80 / 1000,      /* this much above the target: drop the oldest input */
    DECLICK_FRAMES = RATE * 4 / 1000,
    CHUNK_FRAMES = 1024, READ_FRAMES = 4096,
    IDLE_MS = 30000, REPORT_MS = 350, WINDOW_MS = 500,
    PCM_PLAYBACK = 0, PCM_NONBLOCK = 1, PCM_INTERLEAVED = 3
};

/* Rate control: step = input frames per output frame = 1 + P * error + integral, error = (fill - target) /
 * target averaged over FILL_MS, the integral follows over INTEGRAL_S; together within +-RATE_RANGE. */
#define RATE_RANGE 0.003
#define RATE_P 0.01
#define INTEGRAL_S 20.0
#define FILL_MS 500.0

enum state { PRIMING, PLAYING, STARVED };
static const char *const state_names[] = {"priming", "playing", "starved"};

struct alsa {
    void *library;
    int (*open)(void **, const char *, int, int);
    int (*format)(const char *);
    int (*set_params)(void *, int, int, unsigned, unsigned, int, unsigned);
    int (*get_params)(void *, unsigned long *, unsigned long *);
    int (*delay)(void *, long *);
    long (*write_frames)(void *, const void *, unsigned long);
    int (*prepare)(void *);
    int (*drop)(void *);
    int (*close)(void *);
    const char *(*error)(int);
};

struct counters {
    unsigned long buffer_frames;
    unsigned long period_frames;
    unsigned long underruns;
    unsigned long dropped;
    unsigned long written;
    unsigned long silence;
    unsigned long starved;
    long pending;
    unsigned long queued;
    unsigned long target;
    long rate_ppm;
    enum state state;
};

static volatile sig_atomic_t stopping;

static void stop(int signal_number) {
    (void)signal_number;
    stopping = 1;
}

static int load_alsa(struct alsa *alsa) {
    alsa->library = dlopen("libasound.so.2", RTLD_NOW | RTLD_LOCAL);
    if (!alsa->library) {
        fprintf(stderr, "ALSA library unavailable: %s\n", dlerror());
        return -1;
    }
#define LOAD(field, name) do { \
    void *symbol = dlsym(alsa->library, name); \
    if (!symbol || sizeof(symbol) != sizeof(alsa->field)) { \
        fprintf(stderr, "ALSA symbol unavailable: %s\n", name); \
        return -1; \
    } \
    memcpy(&alsa->field, &symbol, sizeof(symbol)); \
} while (0)
    LOAD(open, "snd_pcm_open");
    LOAD(format, "snd_pcm_format_value");
    LOAD(set_params, "snd_pcm_set_params");
    LOAD(get_params, "snd_pcm_get_params");
    LOAD(delay, "snd_pcm_delay");
    LOAD(write_frames, "snd_pcm_writei");
    LOAD(prepare, "snd_pcm_prepare");
    LOAD(drop, "snd_pcm_drop");
    LOAD(close, "snd_pcm_close");
    LOAD(error, "snd_strerror");
#undef LOAD
    return 0;
}

static int usable_device(const char *name) {
    static const char *reserved[] = {
        "carplay", "androidauto", "android_auto", "carlife", "mediasink_audioout", "hfp",
        "emergency", "ecall", "speech", "voice", "navigation", "ringtone", "bluetooth", "a2dp",
        "warning", "systemtone", "radio", "assistant", "oapgenericmedia"
    };
    char lower[161];
    size_t length = strlen(name), i;
    if (!length || length >= sizeof(lower) || !isalnum((unsigned char)name[0])) return 0;
    for (i = 0; i < length; i++) {
        unsigned char ch = (unsigned char)name[i];
        if (!isalnum(ch) && strchr("_.:,+-", ch) == NULL) return 0;
        lower[i] = (char)tolower(ch);
    }
    lower[length] = '\0';
    if (strstr(lower, "default") || strstr(lower, "dmix") || !strncmp(lower, "hw:", 3) ||
        !strncmp(lower, "plughw:", 7) || !strncmp(lower, "plug:hw:", 8)) return 0;
    for (i = 0; i < sizeof(reserved) / sizeof(reserved[0]); i++) {
        /* CarLifeMedia (source 287) is unused outside China: GameStation advertises and connects it
         * itself (as Moonride does) and may play into exactly its SmartX endpoint, nothing else of CarLife. */
        if (!strcmp(reserved[i], "carlife") && (!strcmp(lower, "smartx:carlifemedia_cf_48_stereo") ||
            !strcmp(lower, "plug:smartx:carlifemedia_cf_48_stereo"))) continue;
        if (strstr(lower, reserved[i])) return 0;
    }
    return 1;
}

static long long monotonic_ms(void) {
    struct timespec time;
    if (clock_gettime(CLOCK_MONOTONIC, &time) < 0) return 0;
    return (long long)time.tv_sec * 1000 + time.tv_nsec / 1000000;
}

static void report(const struct counters *stats) {
    printf("{\"bufferFrames\":%lu,\"periodFrames\":%lu,\"pendingFrames\":%ld,"
           "\"underruns\":%lu,\"droppedFrames\":%lu,\"writtenFrames\":%lu,"
           "\"queuedFrames\":%lu,\"targetFrames\":%lu,\"silenceFrames\":%lu,\"starved\":%lu,"
           "\"ratePpm\":%ld,\"state\":\"%s\"}\n",
           stats->buffer_frames, stats->period_frames, stats->pending,
           stats->underruns, stats->dropped, stats->written,
           stats->queued, stats->target, stats->silence, stats->starved,
           stats->rate_ppm, state_names[stats->state]);
    fflush(stdout);
}

static int recover(const struct alsa *alsa, void *pcm, int result, struct counters *stats) {
    if (result == -EPIPE || result == -ESTRPIPE) {
        stats->underruns++;
        result = alsa->prepare(pcm);
    }
    if (result < 0) fprintf(stderr, "ALSA playback: %s\n", alsa->error(result));
    return result;
}

/* Input queue (a ring of frames) and the resampler reading it. */
struct player {
    short queue[QUEUE_FRAMES * CHANNELS];
    size_t head, count;                 /* oldest frame, frames queued */
    double phase, step, integral, fill; /* position after frame 0, frames in per frame out, controller */
    float prev[CHANNELS];               /* the frame before frame 0 */
    float last[CHANNELS];               /* the last sample sent */
    float offset[CHANNELS];             /* declick: what is still added to the next samples */
    unsigned declick;                   /* samples left to fade the offset out */
    int jump;                           /* the next sample follows a jump */
    short out[CHUNK_FRAMES * CHANNELS];
    size_t out_pos, out_len;            /* rendered, not yet accepted by the device */
    int out_silence;
};

static float queued_sample(const struct player *p, size_t frame, int channel) {
    return p->queue[((p->head + frame) % QUEUE_FRAMES) * CHANNELS + (size_t)channel];
}

static void consume(struct player *p, size_t frames) {
    if (frames > p->count) frames = p->count;
    p->head = (p->head + frames) % QUEUE_FRAMES;
    p->count -= frames;
}

/* A jump in the signal (drop, gap, start): the next samples start where the last one ended. */
static void mark_jump(struct player *p) { p->jump = 1; }

static void push(struct player *p, const unsigned char *bytes, size_t frames, struct counters *stats) {
    if (frames > QUEUE_FRAMES) {
        bytes += (frames - QUEUE_FRAMES) * FRAME_BYTES;
        stats->dropped += frames - QUEUE_FRAMES;
        frames = QUEUE_FRAMES;
    }
    if (p->count + frames > QUEUE_FRAMES) {
        size_t drop = p->count + frames - QUEUE_FRAMES;
        stats->dropped += drop;
        consume(p, drop);
        if (p->count) {
            p->prev[0] = queued_sample(p, 0, 0);
            p->prev[1] = queued_sample(p, 0, 1);
        }
        mark_jump(p);
    }
    while (frames) {
        size_t tail = (p->head + p->count) % QUEUE_FRAMES, part = QUEUE_FRAMES - tail;
        if (part > frames) part = frames;
        memcpy(p->queue + tail * CHANNELS, bytes, part * FRAME_BYTES);
        bytes += part * FRAME_BYTES;
        p->count += part;
        frames -= part;
    }
}

static short emit(struct player *p, int channel, float value) {
    if (p->declick) {
        value += p->offset[channel] * (float)p->declick / (float)(DECLICK_FRAMES * CHANNELS);
        p->declick--;
    }
    p->last[channel] = value;
    if (value > 32767.0f) return 32767;
    if (value < -32768.0f) return -32768;
    return (short)(value < 0 ? value - 0.5f : value + 0.5f);
}

static void start_frame(struct player *p, float left, float right) {
    if (!p->jump) return;
    p->jump = 0;
    p->offset[0] = p->last[0] - left;
    p->offset[1] = p->last[1] - right;
    p->declick = DECLICK_FRAMES * CHANNELS;
}

/* Up to `want` frames from the queue at the current step (Catmull-Rom between frames 0 and 1). */
static size_t render(struct player *p, size_t want) {
    size_t made = 0;
    while (made < want && p->count >= 3) {
        float t = (float)p->phase, y[CHANNELS];
        int c;
        for (c = 0; c < CHANNELS; c++) {
            float a = p->prev[c], b = queued_sample(p, 0, c), d = queued_sample(p, 1, c), e = queued_sample(p, 2, c);
            y[c] = b + 0.5f * t * (d - a + t * (2.0f * a - 5.0f * b + 4.0f * d - e + t * (3.0f * (b - d) + e - a)));
        }
        start_frame(p, y[0], y[1]);
        p->out[made * CHANNELS] = emit(p, 0, y[0]);
        p->out[made * CHANNELS + 1] = emit(p, 1, y[1]);
        made++;
        p->phase += p->step;
        while (p->phase >= 1.0 && p->count) {
            p->phase -= 1.0;
            p->prev[0] = queued_sample(p, 0, 0);
            p->prev[1] = queued_sample(p, 0, 1);
            consume(p, 1);
        }
    }
    p->out_pos = 0;
    p->out_len = made;
    p->out_silence = 0;
    return made;
}

static size_t render_silence(struct player *p, size_t want) {
    size_t i;
    if (want > CHUNK_FRAMES) want = CHUNK_FRAMES;
    start_frame(p, 0.0f, 0.0f);
    for (i = 0; i < want; i++) {
        p->out[i * CHANNELS] = emit(p, 0, 0.0f);
        p->out[i * CHANNELS + 1] = emit(p, 1, 0.0f);
    }
    p->out_pos = 0;
    p->out_len = want;
    p->out_silence = 1;
    return want;
}

/* Rate control from the average fill (queue + device) against the target. */
static void steer(struct player *p, double fill, double ms, unsigned long target) {
    double error, step;
    if (ms > 100.0) ms = 100.0;
    p->fill += (fill - p->fill) * (ms >= FILL_MS ? 1.0 : ms / FILL_MS);
    error = (p->fill - (double)target) / (double)target;
    if (error > 1.0) error = 1.0;
    if (error < -1.0) error = -1.0;
    p->integral += RATE_P * error * ms / 1000.0 / INTEGRAL_S;
    if (p->integral > RATE_RANGE) p->integral = RATE_RANGE;
    if (p->integral < -RATE_RANGE) p->integral = -RATE_RANGE;
    step = 1.0 + RATE_P * error + p->integral;
    if (step > 1.0 + RATE_RANGE) step = 1.0 + RATE_RANGE;
    if (step < 1.0 - RATE_RANGE) step = 1.0 - RATE_RANGE;
    p->step = step;
}

static long idle_limit(void) {
    const char *value = getenv("GAMESTATION_PCM_IDLE_MS");
    long ms = value ? strtol(value, NULL, 10) : 0;
    return ms >= 100 && ms <= 600000 ? ms : IDLE_MS;
}

static int play(const struct alsa *alsa, void *pcm, struct counters *stats) {
    static struct player player;
    static unsigned char input[READ_FRAMES * FRAME_BYTES + FRAME_BYTES];
    struct player *p = &player;
    size_t tail = 0;
    const unsigned long buffer = stats->buffer_frames, period = stats->period_frames;
    const unsigned long target = TARGET_FRAMES > buffer + period ? TARGET_FRAMES : buffer + period;
    const unsigned long ceiling = target + CEILING_FRAMES;
    /* Below this much in the device a gap is bridged with silence (one period and 4 ms). */
    unsigned long low = period + RATE * 4 / 1000;
    int wait_ms = (int)(period * 1000 / RATE / 2);
    const long idle_ms = idle_limit();
    long long now = monotonic_ms(), last_input = now, last_report = now, last_steer = now, window_start = now;
    unsigned long low_fill = (unsigned long)-1;
    struct pollfd source = {.fd = STDIN_FILENO, .events = POLLIN};
    if (low > buffer / 2 && period >= buffer / 2) low = buffer / 2;
    if (wait_ms < 2) wait_ms = 2;
    if (wait_ms > 10) wait_ms = 10;
    p->step = 1.0;
    stats->target = target;
    stats->state = PRIMING;
    report(stats);
    while (!stopping) {
        int status = poll(&source, 1, wait_ms);
        if (status < 0 && errno == EINTR) continue;
        if (status < 0 || (source.revents & (POLLERR | POLLNVAL))) {
            fprintf(stderr, "PCM input unavailable\n");
            return 1;
        }
        if (stopping) break;
        now = monotonic_ms();
        if (status > 0 && (source.revents & POLLIN)) {
            ssize_t size = read(STDIN_FILENO, input + tail, sizeof(input) - tail);
            if (size < 0 && errno == EINTR) continue;
            if (!size) break;
            if (size < 0) {
                fprintf(stderr, "PCM read: %s\n", strerror(errno));
                return 1;
            }
            size_t total = tail + (size_t)size;
            push(p, input, total / FRAME_BYTES, stats);
            tail = total % FRAME_BYTES;
            memmove(input, input + total - tail, tail);
            last_input = now;
        } else if (status > 0 && (source.revents & POLLHUP)) {
            break;
        }
        if (now - last_input >= idle_ms) {
            fprintf(stderr, "PCM input idle\n");
            return 1;
        }

        long delay = 0;
        int result = alsa->delay(pcm, &delay);
        if (result == -EPIPE || result == -ESTRPIPE) {
            if (recover(alsa, pcm, result, stats) < 0) return 1;
            stats->state = PRIMING;
            delay = 0;
        } else if (result < 0 || delay < 0) {
            delay = 0;
        }
        if ((unsigned long)delay > buffer) delay = (long)buffer;
        unsigned long fill = p->count + (unsigned long)delay + (p->out_len - p->out_pos);

        /* A burst (an app catching up, a decoder resumed): when even the lowest fill of the last half second
         * stayed above the ceiling, play on from the newest target's worth. */
        if (stats->state == PLAYING && fill < low_fill) low_fill = fill;
        if (now - window_start >= WINDOW_MS) {
            if (stats->state == PLAYING && low_fill > ceiling && low_fill != (unsigned long)-1 && p->count > 3) {
                size_t drop = low_fill - target;
                if (drop > p->count - 3) drop = p->count - 3;
                consume(p, drop);
                stats->dropped += drop;
                p->prev[0] = queued_sample(p, 0, 0);
                p->prev[1] = queued_sample(p, 0, 1);
                mark_jump(p);
                fill -= drop;
                p->fill = (double)fill;
            }
            low_fill = (unsigned long)-1;
            window_start = now;
        }
        if (stats->state != PLAYING && fill >= target && p->count >= 3) {
            if (stats->state == STARVED) mark_jump(p);
            stats->state = PLAYING;
            p->fill = (double)fill;
            last_steer = now;
        } else if (stats->state == PLAYING && p->count < 3 && p->out_pos == p->out_len && (unsigned long)delay < low) {
            stats->state = STARVED;
            stats->starved++;
            mark_jump(p);
        }
        if (stats->state == PLAYING) {
            steer(p, (double)fill, (double)(now - last_steer), target);
            last_steer = now;
        }

        unsigned long room = buffer > (unsigned long)delay ? buffer - (unsigned long)delay : 0;
        while (room && !stopping) {
            if (p->out_pos == p->out_len) {
                size_t want = room < CHUNK_FRAMES ? room : CHUNK_FRAMES;
                if (stats->state == PLAYING) {
                    if (!render(p, want)) break;
                } else if (stats->state == STARVED && (unsigned long)delay < low) {
                    unsigned long top = low + period / 2 - (unsigned long)delay;
                    render_silence(p, top < want ? top : want);
                } else {
                    break;
                }
            }
            size_t frames = p->out_len - p->out_pos;
            if (frames > room) frames = room;
            long written = alsa->write_frames(pcm, p->out + p->out_pos * CHANNELS, frames);
            if (written == -EPIPE || written == -ESTRPIPE) {
                if (recover(alsa, pcm, (int)written, stats) < 0) return 1;
                written = stopping ? 0 : alsa->write_frames(pcm, p->out + p->out_pos * CHANNELS, frames);
                if (written < 0 && written != -EAGAIN && written != -EPIPE && written != -ESTRPIPE) {
                    fprintf(stderr, "ALSA write after recovery: %s\n", alsa->error((int)written));
                    return 1;
                }
                delay = 0;
                room = buffer;
            } else if (written < 0 && written != -EAGAIN) {
                fprintf(stderr, "ALSA write: %s\n", alsa->error((int)written));
                return 1;
            }
            if (written <= 0) break;
            if (p->out_silence) stats->silence += (unsigned long)written;
            else stats->written += (unsigned long)written;
            p->out_pos += (size_t)written;
            delay += written;
            room = room > (unsigned long)written ? room - (unsigned long)written : 0;
            if ((size_t)written < frames) break;
        }
        stats->pending = delay;
        stats->queued = p->count;
        stats->rate_ppm = (long)((p->step - 1.0) * 1e6 + (p->step >= 1.0 ? 0.5 : -0.5));
        if (now - last_report >= REPORT_MS) {
            report(stats);
            last_report = now;
        }
    }
    stats->queued = p->count;
    report(stats);
    return 0;
}

int main(int argc, char **argv) {
    struct alsa alsa = {0};
    struct counters stats = {0};
    struct sigaction action = {.sa_handler = stop};
    void *pcm = NULL;
    int status = 1;
    int probe = argc == 3 && !strcmp(argv[1], "--probe");
    const char *device = probe ? argv[2] : argc == 2 ? argv[1] : "";
    if (!usable_device(device)) {
        fprintf(stderr, "Specify a verified dedicated ALSA PCM endpoint\n");
        return 2;
    }
    sigemptyset(&action.sa_mask);
    sigaction(SIGTERM, &action, NULL);
    sigaction(SIGINT, &action, NULL);
    if (load_alsa(&alsa) < 0) goto done;
    int format = alsa.format("S16_LE");
    int result = format < 0 ? format : alsa.open(&pcm, device, PCM_PLAYBACK, PCM_NONBLOCK);
    if (result < 0) {
        fprintf(stderr, "ALSA open: %s\n", alsa.error(result));
        goto done;
    }
    result = alsa.set_params(pcm, format, PCM_INTERLEAVED, CHANNELS, RATE, 0, BUFFER_US);
    if (result < 0 || (result = alsa.get_params(pcm, &stats.buffer_frames, &stats.period_frames)) < 0) {
        fprintf(stderr, "ALSA format negotiation: %s\n", alsa.error(result));
        goto done;
    }
    if (!stats.buffer_frames || !stats.period_frames || stats.buffer_frames > MAX_DEVICE_FRAMES) {
        fprintf(stderr, "ALSA negotiated buffer outside real-time limits\n");
        goto done;
    }
    if (probe) { report(&stats); status = 0; }
    else status = play(&alsa, pcm, &stats);
done:
    if (pcm) {
        alsa.drop(pcm);
        alsa.close(pcm);
    }
    /* The SmartX plugin brings BMW's logging library (libdlt). As nobody (the service) it cannot reach the
     * DLT daemon (/run/dlt-files belongs to sin_dlt), and its exit handler then retries for 10 s before the
     * process ends (seen on a G-series MGU: every probe took 10 s, GameStation gave up after 5 s). The
     * stream is closed at this point: leave without exit handlers, and without dlclose, which can run them. */
    fflush(stdout);
    fflush(stderr);
    _exit(status);
}
