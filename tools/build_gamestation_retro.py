#!/usr/bin/env python3
"""Build the GameStation libretro tool using Zig 0.14.1 and GNU strip.

--toolchain gcc builds the GCC cores (nds, n64, snes, gb, md and the Retro Cores 0.7.0 ones: sgx, lynx,
coleco, vectrex, a800, pokemini, neogeo, megacd; all of them without --core) and the worker with the host
GCC instead: tools/glibc217 pins every glibc symbol to a version in glibc 2.17,
libstdc++ and libgcc are linked statically, and the result is checked for newer symbol versions.
This is how those cores and the worker of GameStation Retro Cores 0.5.0 were built (GCC 13.3,
glibc 2.39 host). tools/glibc217/gs-cc wraps the compiler for every core but nds.
"""
from pathlib import Path
import argparse
import os
import re
import shlex
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
NATIVE = ROOT / 'native/gamestation-retro'
SOURCES = ROOT / 'tools/retro_sources'
GLIBC217 = ROOT / 'tools/glibc217'
CORES = {
    'nes': ('fceumm_libretro.so', 'fb919fb', ['HAVE_HDPACK=0', 'HAVE_NTSC=0']),
    'gba': ('gpsp_libretro.so', '5819380', ['HAVE_DYNAREC=0']),
    'a26': ('stella2014_libretro.so', '7d1361e', []),
    'a78': ('prosystem_libretro.so', '8a88014', []),
    'pce': ('mednafen_pce_fast_libretro.so', '4cf066e', ['HAVE_CHD=0']),
    'vb': ('mednafen_vb_libretro.so', 'd5ae54c', []),
    'ws': ('mednafen_wswan_libretro.so', '4b01295', []),
    'ngp': ('mednafen_ngp_libretro.so', 'a50d5ac', []),
    'ps1': ('pcsx_rearmed_libretro.so', '0f544ce',
            ['DYNAREC=lightrec', 'BUILTIN_GPU=peops', 'HAVE_CHD=1',
             'HAVE_PHYSICAL_CDROM=0', 'USE_ASYNC_GPU=0', 'USE_ASYNC_SPU=0']),
    # melonDS: x86-64 JIT, software renderer (threaded), FreeBIOS, no OpenGL or Wi-Fi.
    'nds': ('melonds_libretro.so', '4081e83', ['DISABLE_OPENGL=1', 'HAVE_WIFI=0']),
    # ParaLLEl N64: no OpenGL/Vulkan, threaded Angrylion software RDP, x86-64 dynarecs.
    'n64': ('parallel_n64_libretro.so', 'df52ac4',
            ['HAVE_OPENGL=0', 'HAVE_PARALLEL=0', 'HAVE_PARALLEL_RSP=0', 'HAVE_THR_AL=1', 'WITH_DYNAREC=x86_64']),
    # Supafaust (Mednafen snes_faust, threaded PPU), Gambatte, BlastEm (x86-64 JIT, no LTO).
    'snes': ('mednafen_supafaust_libretro.so', '642d1d1', []),
    'gb': ('gambatte_libretro.so', 'b14881d', []),
    'md': ('blastem_libretro.so', 'b910633', ['CORE_ARGS=NOLTO=1']),
    # Retro Cores 0.7.0 (keys are the .so names; sgx also runs PC Engine CD, a800 the 5200, neogeo the CD).
    'sgx': ('mednafen_supergrafx_libretro.so', '9c11dcd', []),
    'lynx': ('handy_libretro.so', 'bc55d46', []),
    # Gearcoleco: LTO would drop the glibc 2.17 symbol pins.
    'coleco': ('platforms/libretro/gearcoleco_libretro.so', 'f5b3014', ['LTO=0']),
    'vectrex': ('vecx_libretro.so', 'dccff54', ['HAS_GPU=0']),
    'a800': ('atari800_libretro.so', '05debff', []),
    'pokemini': ('pokemini_libretro.so', '132111b', []),
    # Geolith: static zlib (the MGU has no libz.so.1 for helper cores).
    'neogeo': ('libretro/geolith_libretro.so', 'b165a0d', ['LIBS=-l:libz.a']),
    'megacd': ('clownmdemu_libretro.so', 'a4e557c', []),
}
GCC_CORES = ['nds', 'n64', 'snes', 'gb', 'md', 'sgx', 'lynx', 'coleco', 'vectrex', 'a800', 'pokemini', 'neogeo', 'megacd']
# Where make runs (relative to the source root) and which makefile it reads, when not ./Makefile.
MAKE_DIR = {'coleco': 'platforms/libretro', 'neogeo': 'libretro'}
MAKEFILE = {'md': 'Makefile.libretro', 'pokemini': 'Makefile.libretro'}
# Local fixes in tools/retro_patches/<core>.patch (sgx: a failed CD open is an error, not a crash).
PATCHES = ROOT / 'tools/retro_patches'


def check_glibc217(path):
    """Fail when a binary needs a glibc newer than 2.17 or a shared libstdc++."""
    dump = subprocess.run(['objdump', '-T', '-p', path], check=True, capture_output=True, text=True).stdout
    bad = sorted({m for m in re.findall(r'GLIBC_2\.(\d+)', dump) if int(m) > 17})
    if bad or 'GLIBCXX' in dump or 'CXXABI' in dump or 'libstdc++' in dump:
        raise SystemExit(f'{path}: needs glibc 2.{bad} or libstdc++')


def build_gcc(args, work, selected):
    """GCC cores and the worker with the host GCC, pinned to glibc 2.17 symbols."""
    include = ['-include', str(GLIBC217 / 'glibc217.h')]
    compat, start = work / 'compat.o', work / 'start.o'
    subprocess.run(['gcc', '-O2', '-fPIC', '-c', '-o', compat, GLIBC217 / 'compat.c'], check=True)
    subprocess.run(['gcc', '-O2', '-fPIC', '-c', '-o', work / 'mvec.o', GLIBC217 / 'mvec.c'], check=True)
    subprocess.run(['gcc', '-c', '-o', start, GLIBC217 / 'start.S'], check=True)
    wrap = str(GLIBC217 / 'gs-cc')
    env = dict(os.environ, GS_COMPAT=str(work))
    for name in selected:
        output, revision, switches = CORES[name]
        source = work / name
        source.mkdir()
        with tarfile.open(SOURCES / (name + '.tar.gz')) as archive:
            archive.extractall(source, filter='data')
        patch = PATCHES / (name + '.patch')
        if patch.exists():
            subprocess.run(['patch', '-p1', '-i', patch], cwd=source, check=True)
        if name == 'nds':
            cc = shlex.join(['gcc', *include, '-O2'])
            cxx = shlex.join(['g++', *include, '-O2'])
            ld = shlex.join(['g++', '-static-libstdc++', '-static-libgcc', '-Wl,-z,noexecstack', str(compat)])
            flags = ['CC=' + cc, 'CXX=' + cxx, 'LD=' + ld,
                     'LIBS=-lm -Wl,--no-as-needed -l:libpthread.so.0 -l:librt.so.1 -l:libdl.so.2']
        else:
            extra = ['-I' + str(GLIBC217 / 'glstub')] if name == 'n64' else []
            flags = ['CC=' + shlex.join([wrap, 'gcc', *extra]), 'CXX=' + shlex.join([wrap, 'g++', *extra])]
        makefile = ['-f', MAKEFILE[name]] if name in MAKEFILE else []
        subprocess.run(['make', *makefile, '-j' + str(args.jobs), 'platform=unix', *flags,
                        'GIT_VERSION= ' + revision, *switches], cwd=source / MAKE_DIR.get(name, '.'), check=True, env=env)
        subprocess.run(['strip', '--strip-unneeded', '-o', work / (name + '.so'), source / output], check=True)
    subprocess.run(['gcc', '-std=c99', '-O2', '-Wall', '-Wextra', '-Werror', *include, '-fPIE', '-pie',
                    '-nostartfiles', '-s', '-o', work / 'mgu-gamestation-retro', start, NATIVE / 'runner.c', compat,
                    '-Wl,--no-as-needed', '-l:libdl.so.2', '-l:libpthread.so.0'], check=True)
    set_mgu_interpreter(work / 'mgu-gamestation-retro')
    for name in [*(key + '.so' for key in selected), 'mgu-gamestation-retro']:
        check_glibc217(work / name)


def set_mgu_interpreter(path):
    # The MGU has its dynamic loader only at /lib/ld-linux-x86-64.so.2 (no /lib64): without this the
    # worker fails on the car with "not found" before main().
    subprocess.run([sys.executable, str(Path(__file__).resolve().parent / 'set_elf_interpreter.py'), str(path)], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--zig', default='zig')
    parser.add_argument('--jobs', type=int, default=4)
    parser.add_argument('--core', choices=CORES, help='rebuild just one core and the worker')
    parser.add_argument('--toolchain', choices=['zig', 'gcc'], default='zig',
                        help='gcc: host GCC with glibc 2.17 pinning (the GCC cores only)')
    args = parser.parse_args()
    if args.toolchain == 'gcc':
        if args.core and args.core not in GCC_CORES:
            parser.error('--toolchain gcc builds only ' + ', '.join(GCC_CORES) + ' and the worker')
        selected = [args.core] if args.core else GCC_CORES
        with tempfile.TemporaryDirectory(prefix='gamestation-retro-') as directory:
            work = Path(directory)
            build_gcc(args, work, selected)
            for name in [*(key + '.so' for key in selected), 'mgu-gamestation-retro']:
                dest = NATIVE / name
                dest.write_bytes((work / name).read_bytes())
                dest.chmod(0o755 if name == 'mgu-gamestation-retro' else 0o644)
        return
    compiler = [args.zig, 'cc', '-target', 'x86_64-linux-gnu.2.17']
    cpp = compiler.copy()
    cpp[1] = 'c++'
    selected = [args.core] if args.core else [key for key in CORES if key not in GCC_CORES]
    with tempfile.TemporaryDirectory(prefix='gamestation-retro-') as directory:
        work = Path(directory)
        for name in selected:
            output, revision, switches = CORES[name]
            source = work / name
            source.mkdir()
            with tarfile.open(SOURCES / (name + '.tar.gz')) as archive:
                archive.extractall(source, filter='data')
            makefile = ['-f', 'Makefile.libretro'] if name == 'nes' else []
            cc = compiler
            if name == 'nes':
                frontend = source / 'Makefile.libretro'
                frontend.write_text(frontend.read_text().replace(' -Wl,--no-undefined', '').replace(' -Wl,-no-undefined', ''))
            if name == 'ps1':
                makefile = ['-f', 'Makefile.libretro']
                cc = [*compiler, '-Wno-error=date-time']
                # Zig's glibc target does not provide GCC's private __cpu_model symbol.
                frontend = source / 'frontend/main.c'
                frontend.write_text(frontend.read_text().replace('#if DO_CPU_CHECKS\n', '#if 0\n'))
            subprocess.run(['make', *makefile, '-j' + str(args.jobs), 'platform=unix',
                            'CC=' + shlex.join(cc), 'CXX=' + shlex.join(cpp),
                            'GIT_VERSION= ' + revision, *switches], cwd=source, check=True)
            subprocess.run(['strip', '--strip-unneeded', '-o', work / (name + '.so'), source / output],
                           check=True)
        subprocess.run([*compiler, '-std=c99', '-O2', '-Wall', '-Wextra', '-Werror', '-s',
                        '-o', work / 'mgu-gamestation-retro', NATIVE / 'runner.c', '-ldl', '-lpthread'], check=True)
        set_mgu_interpreter(work / 'mgu-gamestation-retro')
        for name in [*(key + '.so' for key in selected), 'mgu-gamestation-retro']:
            dest = NATIVE / name
            dest.write_bytes((work / name).read_bytes())
            dest.chmod(0o755 if name == 'mgu-gamestation-retro' else 0o644)


if __name__ == '__main__':
    main()
