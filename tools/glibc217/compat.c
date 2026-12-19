/* glibc 2.17 compatibility for a core built against newer glibc headers.
 * All definitions are hidden: they satisfy this library's own references only. */
#define _GNU_SOURCE
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#define HIDDEN __attribute__((visibility("hidden")))

/* glibc 2.32: read by libstdc++ to skip atomics; 0 keeps them (always correct). */
HIDDEN char __libc_single_threaded = 0;

/* glibc 2.38 C23 entry points used by headers in _GNU_SOURCE/C++ mode. The plain
 * names would be redirected to these again, so call the original versions by symbol. */
extern long gs_strtol(const char *, char **, int);
extern unsigned long gs_strtoul(const char *, char **, int);
extern long long gs_strtoll(const char *, char **, int);
extern unsigned long long gs_strtoull(const char *, char **, int);
extern int gs_vsscanf(const char *, const char *, va_list);
__asm__(".symver gs_strtol,strtol@GLIBC_2.2.5");
__asm__(".symver gs_strtoul,strtoul@GLIBC_2.2.5");
__asm__(".symver gs_strtoll,strtoll@GLIBC_2.2.5");
__asm__(".symver gs_strtoull,strtoull@GLIBC_2.2.5");
__asm__(".symver gs_vsscanf,vsscanf@GLIBC_2.2.5");
HIDDEN long __isoc23_strtol(const char *s, char **e, int b) { return gs_strtol(s, e, b); }
HIDDEN unsigned long __isoc23_strtoul(const char *s, char **e, int b) { return gs_strtoul(s, e, b); }
HIDDEN long long __isoc23_strtoll(const char *s, char **e, int b) { return gs_strtoll(s, e, b); }
HIDDEN unsigned long long __isoc23_strtoull(const char *s, char **e, int b) { return gs_strtoull(s, e, b); }
HIDDEN int __isoc23_sscanf(const char *s, const char *f, ...)
{
    va_list a; va_start(a, f); int r = gs_vsscanf(s, f, a); va_end(a); return r;
}

/* glibc 2.33 exported stat/fstat/lstat; older releases only have __xstat. */
extern int __xstat(int, const char *, struct stat *);
extern int __fxstat(int, int, struct stat *);
extern int __lxstat(int, const char *, struct stat *);
__asm__(".symver __xstat,__xstat@GLIBC_2.2.5");
__asm__(".symver __fxstat,__fxstat@GLIBC_2.2.5");
__asm__(".symver __lxstat,__lxstat@GLIBC_2.2.5");
HIDDEN int stat(const char *p, struct stat *b) { return __xstat(1, p, b); }
HIDDEN int fstat(int f, struct stat *b) { return __fxstat(1, f, b); }
HIDDEN int lstat(const char *p, struct stat *b) { return __lxstat(1, p, b); }
/* x86-64: struct stat64 is struct stat (Gearcoleco calls fstat64). */
extern int __fxstat64(int, int, struct stat64 *);
__asm__(".symver __fxstat64,__fxstat64@GLIBC_2.2.5");
HIDDEN int fstat64(int f, struct stat64 *b) { return __fxstat64(1, f, b); }

/* Used by the statically linked libstdc++/libgcc (built against newer glibc). */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <unistd.h>
#include <sys/syscall.h>

HIDDEN int __isoc23_vsscanf(const char *s, const char *f, va_list a) { return gs_vsscanf(s, f, a); }

/* glibc 2.25 getentropy / 2.36 arc4random (std::random_device). */
HIDDEN int getentropy(void *buf, size_t len)
{
    if (len > 256) { errno = EIO; return -1; }
    unsigned char *p = buf;
    while (len) {
        long n = syscall(SYS_getrandom, p, len, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) {
            int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
            if (fd < 0) return -1;
            n = read(fd, p, len);
            close(fd);
            if (n <= 0) { errno = EIO; return -1; }
        }
        p += n; len -= (size_t)n;
    }
    return 0;
}
HIDDEN uint32_t arc4random(void)
{
    uint32_t v = 0;
    if (getentropy(&v, sizeof v) < 0) v = (uint32_t)rand();
    return v;
}

/* glibc 2.34 moved these into libc with a new version; bind the 2.2.5 ones. */
extern int gs_real_pthread_once(pthread_once_t *, void (*)(void));
extern int gs_real_pthread_key_create(pthread_key_t *, void (*)(void *));
__asm__(".symver gs_real_pthread_once,pthread_once@GLIBC_2.2.5");
__asm__(".symver gs_real_pthread_key_create,pthread_key_create@GLIBC_2.2.5");
HIDDEN int pthread_once(pthread_once_t *o, void (*f)(void)) { return gs_real_pthread_once(o, f); }
HIDDEN int __pthread_key_create(pthread_key_t *k, void (*d)(void *)) { return gs_real_pthread_key_create(k, d); }

/* glibc 2.35 _dl_find_object, which the static libgcc unwinder uses to find .eh_frame_hdr
 * (C++ exceptions). Rebuilt on dl_iterate_phdr, which glibc 2.17 has. */
#include <dlfcn.h>
#include <link.h>
struct gs_find { uintptr_t pc; struct dl_find_object *out; };
static int gs_find_phdr(struct dl_phdr_info *info, size_t size, void *data)
{
    struct gs_find *f = data;
    uintptr_t lo = UINTPTR_MAX, hi = 0;
    const void *eh = NULL;
    int inside = 0;
    (void)size;
    for (int i = 0; i < info->dlpi_phnum; i++) {
        const ElfW(Phdr) *ph = &info->dlpi_phdr[i];
        uintptr_t start = info->dlpi_addr + ph->p_vaddr, end = start + ph->p_memsz;
        if (ph->p_type == PT_LOAD) {
            if (start < lo) lo = start;
            if (end > hi) hi = end;
            if (f->pc >= start && f->pc < end) inside = 1;
        } else if (ph->p_type == PT_GNU_EH_FRAME) eh = (const void *)start;
    }
    if (!inside) return 0;
    memset(f->out, 0, sizeof(*f->out));
    f->out->dlfo_map_start = (void *)lo;
    f->out->dlfo_map_end = (void *)hi;
    f->out->dlfo_eh_frame = (void *)eh;
    return 1;
}
HIDDEN int _dl_find_object(void *pc, struct dl_find_object *r)
{
    struct gs_find f = {(uintptr_t)pc, r};
    return dl_iterate_phdr(gs_find_phdr, &f) ? 0 : -1;
}

/* glibc 2.38 C23 fscanf (N64 core) and 2.33 fstatat. */
extern int gs_vfscanf(FILE *, const char *, va_list);
__asm__(".symver gs_vfscanf,vfscanf@GLIBC_2.2.5");
HIDDEN int __isoc23_fscanf(FILE *s, const char *f, ...)
{
    va_list a; va_start(a, f); int r = gs_vfscanf(s, f, a); va_end(a); return r;
}
extern int __fxstatat(int, int, const char *, struct stat *, int);
__asm__(".symver __fxstatat,__fxstatat@GLIBC_2.4");
HIDDEN int fstatat(int d, const char *p, struct stat *b, int fl) { return __fxstatat(1, d, p, b, fl); }

