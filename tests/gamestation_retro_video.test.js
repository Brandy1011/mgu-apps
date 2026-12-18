'use strict';

// The worker's direct-video conversion (Retro Cores 0.6.0) gives the same I420 bytes as the per-pixel
// algorithm before it, for many picture sizes and all three libretro pixel formats. Needs gcc on Linux.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');

function test() {
    if (process.platform !== 'linux' || spawnSync('gcc', ['--version']).status !== 0) {
        console.log('skip: direct video conversion check needs gcc on Linux');
        return;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-video-')), bin = path.join(dir, 'reference');
    try {
        const build = spawnSync('gcc', ['-std=c99', '-O2', '-Wall', '-Wextra', '-I', path.join(__dirname, '../native/gamestation-retro'),
            '-o', bin, path.join(__dirname, 'fixtures/gamestation_video_reference.c'), '-ldl', '-lpthread'], {encoding: 'utf8'});
        assert.strictEqual(build.status, 0, build.stderr);
        const run = spawnSync(bin, [], {encoding: 'utf8', timeout: 120000});
        assert.strictEqual(run.status, 0, run.stdout + run.stderr);
        const cases = /(\d+) cases, 0 mismatches/.exec(run.stdout);
        assert.ok(cases && +cases[1] >= 500, run.stdout);
        console.log('ok: direct video conversion identical to the per-pixel algorithm in ' + cases[1] + ' cases; ' +
            run.stdout.split('\n').filter(l => /^256x224/.test(l)).join(''));
    } finally {
        fs.readdirSync(dir).forEach(n => fs.unlinkSync(path.join(dir, n)));
        fs.rmdirSync(dir);
    }
}

if (require.main === module) {
    try { test(); } catch (error) { console.error(error); process.exitCode = 1; }
}
module.exports = {test};
