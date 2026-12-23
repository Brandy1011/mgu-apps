'use strict';
/*
 * Cache index durability for online_lossless.
 *
 * index.json used to be written in place: a power cut mid-write left a
 * truncated file, startup treated it as an empty cache, and every song
 * on disk became an orphan that was never evicted (the 768MB cap stopped
 * applying and songs were re-downloaded over the phone hotspot).
 * Writes are now tmp+rename, and startup prunes dead entries, sweeps
 * orphan audio/part/tag files and re-applies the cap.
 */
const fs = require('fs');
const path = require('path');

/** Atomic index write: tmp file in the same dir, fsync, rename over. */
function saveIndexAtomic(indexFile, index) {
    const tmp = indexFile + '.tmp-' + process.pid;
    const fd = fs.openSync(tmp, 'w');
    try {
        fs.writeSync(fd, JSON.stringify(index));
        try { fs.fsyncSync(fd); } catch (_) {}
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, indexFile);
}

/**
 * Evict oldest entries until total <= cap, skipping the protected
 * (currently playing) key instead of stopping at it: stopping let the
 * cache stay over cap for as long as the oldest song kept playing.
 * Mutates `index` (sorted oldest-first) and deletes victim files.
 * Returns the remaining total bytes.
 */
function evictToCap(index, cacheDir, cap, protectKey) {
    index.sort((a, b) => (a.at || 0) - (b.at || 0));
    let total = index.reduce((n, e) => n + (e.bytes || 0), 0);
    while (total > cap && index.length > 1) {
        const i = index.findIndex(e => e.key !== protectKey);
        if (i < 0) break; // only the playing song is left
        const victim = index[i];
        total -= victim.bytes || 0;
        try { fs.unlinkSync(path.join(cacheDir, victim.file)); } catch (_) {}
        index.splice(i, 1);
    }
    return total;
}

/**
 * Load index.json and reconcile it with the files actually on disk.
 * - Corrupt / non-array index: start empty (rebuilt) instead of
 *   pretending the songs on disk do not exist.
 * - Entries whose file is gone are pruned; entry.bytes is refreshed
 *   from the real file size (retagging changes it after cacheAdd).
 * - Orphan files are swept: unindexed .flac/.mp3/.cover, leftover
 *   .part downloads, .tag retag temps, .stream-* snapshots and index
 *   tmp files. Unknown files are left alone.
 * - The cap is re-applied so a rebuilt index cannot leave the cache
 *   over cap forever.
 * Returns { index, rebuilt, swept }.
 */
function loadCacheIndex(cacheDir, cap, log) {
    const indexFile = path.join(cacheDir, 'index.json');
    let index = null, rebuilt = false;
    try {
        const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
        if (Array.isArray(parsed)) index = parsed;
    } catch (_) {}
    if (!index) { index = []; rebuilt = true; }
    index = index.filter(e => e && e.key && e.file &&
        path.basename(e.file) === e.file);
    const kept = [];
    for (const e of index) {
        try {
            const st = fs.statSync(path.join(cacheDir, e.file));
            if (!st.isFile() || st.size <= 0) continue;
            e.bytes = st.size;
            kept.push(e);
        } catch (_) { /* file gone: prune the entry */ }
    }
    index = kept;
    const keepFiles = {};
    index.forEach(e => {
        keepFiles[e.file] = true;
        // cover sidecar shares the audio file's md5 base name
        keepFiles[e.file.replace(/\.[^.]+$/, '.cover')] = true;
    });
    let swept = 0;
    try {
        fs.readdirSync(cacheDir).forEach(f => {
            if (f === 'index.json' || keepFiles[f]) return;
            if (f.indexOf('.stream-') === 0 || /\.part$/.test(f) ||
                /\.tag$/.test(f) || /^index\.json\.tmp-/.test(f) ||
                /\.(flac|mp3|cover)$/i.test(f)) {
                try { fs.unlinkSync(path.join(cacheDir, f)); swept++; } catch (_) {}
            }
        });
    } catch (_) {}
    const before = index.length;
    evictToCap(index, cacheDir, cap, null);
    if (rebuilt || swept || index.length !== before) {
        try { saveIndexAtomic(indexFile, index); } catch (_) {}
        if (log) log.warn('[lossless] cache index ' +
            (rebuilt ? 'rebuilt' : 'reconciled') + ': ' + index.length +
            ' songs, swept ' + swept + ' orphan files');
    }
    return { index, rebuilt, swept };
}

module.exports = { saveIndexAtomic, evictToCap, loadCacheIndex };
