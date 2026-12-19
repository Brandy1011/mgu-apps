'use strict';

// The Store tool mgu-video-ytdlp: catalog entry (required by Video Hub, needs only mgu-python), files, the
// README's sha256s, Video Hub looks in its folder, and the wrapper: yt-dlp runs in Python 3.12 with Node.js 22
// as its JavaScript runtime when there is one, else the bundled QuickJS-ng; YouTube's solver (yt-dlp-ejs) runs
// in that QuickJS as in Node; a clear error without Python.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const root = path.join(__dirname, '..');
const dir = path.join(root, 'native/video-ytdlp');
const comp = JSON.parse(fs.readFileSync(path.join(dir, 'component.json'), 'utf8'));
const repo = JSON.parse(fs.readFileSync(path.join(root, 'mgu-repo.json'), 'utf8'));
const tool = repo.components.find(e => e.id === 'mgu-video-ytdlp');
const hub = repo.components.find(e => e.id === 'mgu_video_hub');

assert.ok(tool, 'catalog lists mgu-video-ytdlp');
assert.strictEqual(tool.path, 'native/video-ytdlp');
assert.strictEqual(tool.version, comp.version);
assert.ok(!tool.optional);
assert.deepStrictEqual(tool.requires, comp.requires);
assert.deepStrictEqual(comp.requires, {'mgu-python': '1.0.2'}, 'only the Store\'s own source: no jap-node22');
assert.strictEqual(hub.requires['mgu-video-ytdlp'], comp.version, 'Video Hub installs yt-dlp with it');
comp.files.forEach(f => assert.ok(fs.existsSync(path.join(dir, f.path)), f.path + ' exists'));
assert.strictEqual(comp.files.find(f => f.path === 'yt-dlp').mode, '0755');
const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'ytdlp.pyz'))).digest('hex');
const readme = fs.readFileSync(path.join(dir, 'README.md'), 'utf8');
assert.ok(readme.indexOf(sha) >= 0, 'README carries the pyz sha256 ' + sha);
const qjs = path.join(dir, 'qjs'), qsha = crypto.createHash('sha256').update(fs.readFileSync(qjs)).digest('hex');
assert.ok(readme.indexOf(qsha) >= 0, 'README carries the qjs sha256 ' + qsha);
const version = /YTDLP_VERSION=(\S+)/.exec(fs.readFileSync(path.join(dir, 'build.sh'), 'utf8'))[1];
assert.ok(comp.title.indexOf(version) >= 0 && tool.title.indexOf(version) >= 0, 'titles name yt-dlp ' + version);
assert.ok(fs.readFileSync(path.join(root, 'apps/mgu_video_hub/main.js'), 'utf8').indexOf("'/var/opt/mgu-video-ytdlp/current'") >= 0);

// the wrapper, with the host's Python 3.12 and Node standing in for mgu-python and jap-node22
const which = n => { try { return cp.execFileSync('sh', ['-c', 'command -v ' + n], {encoding:'utf8'}).trim(); } catch (_) { return null; } };
const py = which('python3.12'), node = process.execPath, wrapper = path.join(dir, 'yt-dlp');
const run = env => cp.spawnSync(wrapper, ['--version'], {env:Object.assign({PATH:'/usr/bin:/bin'}, env), encoding:'utf8'});
// the MGU has no public CA bundle: the wrapper hands Python the tool's own (certifi), unless one is set
const caSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'cacert.pem'))).digest('hex');
assert.ok(readme.indexOf(caSha) >= 0, 'README carries the cacert.pem sha256 ' + caSha);
assert.ok((fs.readFileSync(path.join(dir, 'cacert.pem'), 'utf8').match(/BEGIN CERTIFICATE/g) || []).length > 100, 'a whole CA bundle');
const fakePy = path.join(require('os').tmpdir(), 'ytdlp-fake-python-' + process.pid);
fs.writeFileSync(fakePy, '#!/bin/sh\necho "$SSL_CERT_FILE"\n', {mode:0o755});
let r = cp.spawnSync(wrapper, ['--version'], {env:{PATH:'/usr/bin:/bin', MGU_YTDLP_PYTHON:fakePy}, encoding:'utf8'});
assert.strictEqual(r.stdout.trim(), path.join(dir, 'cacert.pem'), 'SSL_CERT_FILE is the bundled CA file');
r = cp.spawnSync(wrapper, ['--version'], {env:{PATH:'/usr/bin:/bin', MGU_YTDLP_PYTHON:fakePy, SSL_CERT_FILE:'/x/own.pem'}, encoding:'utf8'});
assert.strictEqual(r.stdout.trim(), '/x/own.pem', 'a CA file set already is kept');
fs.unlinkSync(fakePy);
r = run({MGU_YTDLP_PYTHON:'/nonexistent/python3'});
assert.strictEqual(r.status, 127); assert.ok(/needs mgu-python/.test(r.stderr));
if (py) {
    r = run({MGU_YTDLP_PYTHON:py, MGU_YTDLP_NODE:node});
    assert.strictEqual(r.status, 0, r.stderr); assert.strictEqual(r.stdout.trim(), version);
    r = run({MGU_YTDLP_PYTHON:py, MGU_YTDLP_NODE:'/nonexistent/node', MGU_YTDLP_QJS:'/nonexistent/qjs'});
    assert.strictEqual(r.status, 0); assert.ok(/no JavaScript runtime/.test(r.stderr));
    // the JavaScript runtime yt-dlp gets: Node 22 when installed, else the bundled QuickJS
    const runtime = env => cp.spawnSync(wrapper, ['-v', '--simulate', '--socket-timeout', '1', 'https://127.0.0.1:9/watch?v=xxxxxxxxxxx'],
        {env:Object.assign({PATH:'/usr/bin:/bin', MGU_YTDLP_PYTHON:py, NO_PROXY:'*'}, env), encoding:'utf8', timeout:60000}).stderr;
    let v = runtime({MGU_YTDLP_NODE:node});
    assert.ok(/JS runtimes: node-/.test(v), 'node:\n' + v.slice(0, 600));
    v = runtime({MGU_YTDLP_NODE:'/nonexistent/node'});
    assert.ok(/JS runtimes: quickjs-ng-0\.18\.0/.test(v), 'quickjs:\n' + v.slice(0, 600));
} else console.log('(no python3.12 here: wrapper run with Python skipped)');

// QuickJS runs YouTube's challenge solver (yt-dlp-ejs, from the pyz) as yt-dlp builds it, and answers like Node
if (process.platform === 'linux' && process.arch === 'x64') {
    const unzip = n => cp.execFileSync('python3', ['-c', 'import sys,zipfile;sys.stdout.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]).decode())',
        path.join(dir, 'ytdlp.pyz'), n], {encoding:'utf8', maxBuffer:16 << 20});
    const data = {type:'player', player:'var a = function(){ return 1 };', requests:[{type:'n', challenges:['abc']}], output_preprocessed:true};
    const script = unzip('yt_dlp_ejs/yt/solver/lib.min.js') +
        '\nfunction require(name) { const result = (lib?.lib ?? lib)[name]; if (!result) { throw `Missing library: ${name}`; } return result; }' +
        '\nif (typeof structuredClone !== "function") { function structuredClone(x) { return JSON.parse(JSON.stringify(x)); } }\n' +
        unzip('yt_dlp_ejs/yt/solver/core.min.js') + '\nconsole.log(JSON.stringify(jsc.default(' + JSON.stringify(data) + ')));\n';
    const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ejs-')), file = path.join(tmp, 'solve.js');
    fs.writeFileSync(file, script);
    const q = cp.spawnSync(qjs, ['--script', file], {env:{}, encoding:'utf8'});
    const n = cp.spawnSync(node, [file], {env:{}, encoding:'utf8'});
    // a made-up player: both parse it with meriyah and reject it the same way (no syntax gap in QuickJS)
    assert.ok(/unexpected structure/.test(q.stdout + q.stderr), 'qjs: ' + (q.stdout + q.stderr).slice(0, 300));
    assert.ok(/unexpected structure/.test(n.stdout + n.stderr), 'node: ' + (n.stdout + n.stderr).slice(0, 300));
    assert.ok(!/SyntaxError|not supported|Missing library/.test(q.stdout + q.stderr));
    fs.rmSync(tmp, {recursive:true, force:true});
}
console.log('mgu-video-ytdlp tests passed: catalog (required, only mgu-python), files, sha256s, own CA bundle, Node or QuickJS runtime, solver in QuickJS');

// Video Hub shows the car's 1.1.0 failure as a line with the remedy, not yt-dlp's cut-off text
const {youtubeError} = require(path.join(root, 'apps/mgu_video_hub/video_bridge'));
assert.ok(/update "Video Hub YouTube \(yt-dlp\)"/.test(youtubeError('ERROR: [youtube] OH76ZY0lQ8Q: Unable to download API page: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: unable to get local issuer certificate')));
assert.strictEqual(youtubeError('ERROR: [youtube] abc: Something new'), 'Something new');
