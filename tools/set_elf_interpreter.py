#!/usr/bin/env python3
"""Point the ELF interpreter (PT_INTERP) of MGU helper executables at the head unit's loader.

The MGU root file system has its dynamic loader only at /lib/ld-linux-x86-64.so.2; there is no
/lib64. Executables linked on an ordinary x86-64 host ask for /lib64/ld-linux-x86-64.so.2 and then
fail on the car with "not found" / spawn ENOENT before main() runs. The new path is shorter than the
old one, so it is written in place and the rest of the segment is filled with NUL bytes.

Usage: set_elf_interpreter.py FILE... [--check]
"""
import struct
import sys

MGU_LOADER = b'/lib/ld-linux-x86-64.so.2'


def interp(data):
    if data[:4] != b'\x7fELF' or data[4] != 2 or data[5] != 1:
        raise ValueError('not a 64-bit little-endian ELF file')
    phoff, = struct.unpack_from('<Q', data, 0x20)
    phentsize, phnum = struct.unpack_from('<HH', data, 0x36)
    for i in range(phnum):
        p_type, _, p_offset, _, _, p_filesz = struct.unpack_from('<IIQQQQ', data, phoff + i * phentsize)
        if p_type == 3:  # PT_INTERP
            return p_offset, p_filesz
    return None


def current(path):
    data = open(path, 'rb').read()
    found = interp(data)
    if not found:
        return None
    off, size = found
    return data[off:off + size].split(b'\0', 1)[0]


def patch(path):
    data = bytearray(open(path, 'rb').read())
    found = interp(data)
    if not found:
        return False  # static: nothing to do
    off, size = found
    if len(MGU_LOADER) + 1 > size:
        raise ValueError(path + ': interpreter segment too small')
    data[off:off + size] = MGU_LOADER + b'\0' * (size - len(MGU_LOADER))
    open(path, 'wb').write(data)
    return True


if __name__ == '__main__':
    files = [a for a in sys.argv[1:] if a != '--check']
    bad = 0
    for f in files:
        if '--check' in sys.argv:
            now = current(f)
            if now not in (None, MGU_LOADER):
                print(f + ': ' + now.decode()); bad = 1
        else:
            patch(f)
            print(f + ': ' + (current(f) or b'static').decode())
    sys.exit(bad)
