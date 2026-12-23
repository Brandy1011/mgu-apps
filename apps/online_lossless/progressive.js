'use strict';
/*
 * Progressive (buffer-then-play) helpers for online_lossless.
 *
 * BMW's MediaPlayer remembers the length a file had when it was opened and
 * does not follow appends (mgu-media-client finding), so a growing .part
 * cannot be handed over directly: we copy an independent prefix snapshot,
 * play that, and later reopen the completed file seeking to the current
 * position. The snapshot is a separate inode, so parallel Range writes to
 * the .part can never pollute what is sounding.
 */
const fs = require('fs');
const { readFlacHead } = require('./cover');

const MiB = 1024 * 1024;

/**
 * Bytes to buffer before first play. FLAC: about 6 s of audio, clamped to
 * 512 KiB-1 MiB. The old 2-4 MiB single-thread prefix took tens of
 * seconds on a slow hotspot - indistinguishable from whole-file download
 * on the car (0.1.116 verdict). 1 MiB is ~8 s of typical FLAC; the
 * parallel remainder only has to outrun playback, and a shortfall shows
 * as buffering, not silence-then-skip. MP3: ~6 s, 192-512 KiB.
 */
function thresholdBytes(kind, total, durationSec) {
    const bps = total > 0 && durationSec > 0 ? total / durationSec : 0;
    if (kind === 'lossy') {
        if (!bps) return 256 * 1024;
        return Math.round(Math.min(512 * 1024, Math.max(192 * 1024, bps * 6)));
    }
    if (!bps) return MiB;
    return Math.round(Math.min(MiB, Math.max(512 * 1024, bps * 6)));
}

/**
 * Status-line text for a progressive session, or '' when the generic
 * busy/download text should show. Waiting for the prefix must show the
 * buffer filling (busy used to cover the percentage, so a slow prefix
 * looked exactly like a whole-file download), and a sounding prefix
 * must say so instead of a bare download percentage.
 */
function streamStatusText(stream, download) {
    if (!stream || stream.complete || stream.userPaused ||
        stream.prefixStarting) return '';
    const kindText = stream.kind === 'lossy' ? '有损' : 'FLAC';
    if (stream.playing) {
        const pct = download && download.total ?
            ' ' + Math.min(100, Math.floor(download.got * 100 / download.total)) + '%' : '';
        return (stream.retrying ? '边下边播·重试下载中 ' : '边下边播 ') +
            kindText + pct;
    }
    if (stream.prefixFailed) return ''; // busy carries the fallback reason
    const threshold = stream.thresholdBytes || 0;
    if (threshold > 0 && download)
        return '缓冲中 ' + (Math.min(download.got, threshold) / MiB).toFixed(1) +
            '/' + (threshold / MiB).toFixed(1) + ' MB';
    return '';
}

/** Seconds of audio in `bytes`, from total/duration when known. */
function bufferedSeconds(bytes, total, durationSec, kind) {
    if (bytes > 0 && total > 0 && durationSec > 0)
        return Math.min(durationSec, bytes / total * durationSec);
    // Fallback rates: FLAC ~125 KB/s, MP3 ~40 KB/s.
    return bytes / (kind === 'lossy' ? 40960 : 128000);
}

/**
 * Copy exactly `bytes` from the head of partFile to snapshotFile.
 * FLAC snapshots are rewritten as STREAMINFO-only with total-samples and
 * MD5 zeroed (unknown length): the original header claims the full song
 * duration and may carry a seektable pointing past the snapshot end,
 * either of which can make a strict parser reject or mis-clock a
 * truncated file. Audio frames are copied untouched. MP3 is copied as-is
 * (player.js already retries metadata-stripped).
 */
function makeSnapshot(partFile, snapshotFile, bytes, kind) {
    return new Promise((resolve, reject) => {
        let head = Buffer.alloc(0), from = 0;
        if (kind !== 'lossy') {
            try {
                const parsed = readFlacHead(partFile);
                const info = parsed.blocks[0];
                if (info && info.type === 0 && parsed.audioAt < bytes) {
                    const body = Buffer.from(info.body);
                    // STREAMINFO: total samples = low nibble of body[13]
                    // plus body[14..17]; MD5 = body[18..33]. Zero both.
                    if (body.length >= 34) {
                        body[13] &= 0xf0;
                        for (let i = 14; i < 34; i++) body[i] = 0;
                    }
                    const blockHead = Buffer.alloc(4);
                    blockHead[0] = 0x80; // STREAMINFO, last metadata block
                    blockHead.writeUIntBE(body.length, 1, 3);
                    head = Buffer.concat([Buffer.from('fLaC', 'ascii'), blockHead, body]);
                    from = parsed.audioAt;
                }
            } catch (_) { head = Buffer.alloc(0); from = 0; }
        }
        const ws = fs.createWriteStream(snapshotFile);
        let settled = false;
        const fail = e => { if (!settled) { settled = true; try { ws.destroy(); } catch (_) {} reject(e); } };
        ws.on('error', fail);
        ws.write(head, err => {
            if (err) return fail(err);
            if (from >= bytes) {
                ws.end(() => { if (!settled) { settled = true; resolve(snapshotFile); } });
                return;
            }
            const rs = fs.createReadStream(partFile, { start: from, end: bytes - 1 });
            rs.on('error', fail);
            rs.pipe(ws);
            ws.on('finish', () => {
                if (settled) return;
                // Sequential downloads report network bytes before the
                // write stream flushes; a short snapshot must fail loudly
                // instead of playing a segment shorter than advertised.
                let size = -1;
                try { size = fs.statSync(snapshotFile).size; } catch (_) {}
                if (size !== head.length + (bytes - from))
                    return fail(new Error('快照不完整 ' + size));
                try { fs.chmodSync(snapshotFile, 0o644); } catch (_) {}
                settled = true;
                resolve(snapshotFile);
            });
        });
    });
}

/** Lossy fallback only when the FLAC attempt actually failed: a user
 * pause during buffer-then-play leaves player.playing false, which is
 * not a failure and must never trigger a lossy re-download. */
function fallbackNeeded(flacOk, playing, paused) {
    return !flacOk && !playing && !paused;
}

const MAX_REOPEN_FAILS = 5;
/** Backoff between complete-file reopen attempts: 2s,4s,8s,16s,30s cap. */
function reopenBackoffMs(fails) {
    return Math.min(30000, 2000 * Math.pow(2, Math.max(0, fails - 1)));
}

/** A player error near the (byte-estimated) segment end is the snapshot
 * running out, not a song error: FLAC is VBR, so the real audio can end
 * seconds before the estimate. Wide tolerance; the reopen/buffer path
 * recovers either way, only a mid-segment error advances the queue. */
function segmentErrorAction(positionSec, segmentEndSec) {
    if (segmentEndSec > 0 && positionSec >= segmentEndSec - 8) return 'segment';
    return 'error';
}

/** Seek target for the reopen: BMW clock (actual audio position) wins;
 * never clamp to the byte-estimated segment end, which would repeat
 * seconds when the real segment ran longer than the estimate. */
function reopenSeekPos(clockSec, wallSec, segmentEndSec, durationSec) {
    let pos = clockSec !== null && clockSec !== undefined && clockSec > 1 ?
        clockSec : wallSec;
    pos = Math.max(0, pos || 0);
    if (durationSec > 0) pos = Math.min(pos, Math.max(0, durationSec - 0.5));
    return pos;
}

/**
 * Status-line text while a whole song downloads before playback
 * (progressive playback off, user decision 2026-12-23: the ~6 s
 * prefix segment ended in a buffering gap on the car). Percentage
 * only once the total is known; '' lets busy carry the text.
 */
function downloadStatusText(download) {
    if (!download || !download.title) return '';
    if (!download.total) return '下载中：' + download.title;
    const pct = Math.min(100, Math.floor((download.got || 0) * 100 / download.total));
    return '下载中 ' + pct + '%：' + download.title;
}

module.exports = { thresholdBytes, bufferedSeconds, makeSnapshot,
    fallbackNeeded, MAX_REOPEN_FAILS, reopenBackoffMs,
    segmentErrorAction, reopenSeekPos, streamStatusText,
    downloadStatusText };
