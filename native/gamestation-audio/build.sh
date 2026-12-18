#!/bin/sh
# Build mgu-gamestation-audio for the MGU (Linux x86-64, glibc >= 2.17) with the host's gcc, as
# native/sound-pcm/build.sh does: tools/glibc217/start.S replaces crt1.o and glibc217.h pins dlopen & co.
# to their oldest versions; the script refuses the result if a symbol needs a version above GLIBC_2.17.
set -eu
cd "$(dirname "$0")"
G=../../tools/glibc217
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
gcc -c -o "$tmp/start.o" "$G/start.S"
gcc -c -std=c99 -O2 -Wall -Wextra -Werror -fno-stack-protector -fno-pie -U_FORTIFY_SOURCE \
    -include "$G/glibc217.h" -o "$tmp/pcm.o" pcm_output.c
gcc -nostartfiles -no-pie -o mgu-gamestation-audio "$tmp/start.o" "$tmp/pcm.o" \
    -Wl,--no-as-needed -l:libdl.so.2 -Wl,--as-needed -s
python3 ../../tools/set_elf_interpreter.py mgu-gamestation-audio   # the MGU has its loader in /lib, not /lib64
bad=$(objdump -T mgu-gamestation-audio | grep -o 'GLIBC_[0-9.]*' | sort -uV | awk -F'[_.]' '$3 > 17 || $2 > 2')
if [ -n "$bad" ]; then echo "needs newer glibc: $bad" >&2; rm -f mgu-gamestation-audio; exit 1; fi
objdump -T mgu-gamestation-audio | grep -o 'GLIBC_[0-9.]*' | sort -uV | tr '\n' ' '; echo
