CC ?= cc
CFLAGS ?= -O2 -Wall -Wextra -Werror
OUTPUT ?= mgu-gamestation-audio

$(OUTPUT): pcm_output.c
	$(CC) -std=c99 $(CFLAGS) -o $@ $< -ldl

.PHONY: dist
# The Store binary (glibc 2.17, the MGU's loader path): gcc and tools/glibc217, see build.sh.
dist:
	./build.sh
