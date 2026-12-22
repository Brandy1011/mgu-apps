'use strict';
/*
 * Real cover art + tags for the cluster.
 *
 * The cluster media widget shows title/artist from the file tags and the
 * cover from the embedded picture; downloaded FLAC/MP3 files carry neither
 * reliably (cluster showed a placeholder grid). So before playback the
 * cached file is retagged once: TITLE/ARTIST/ALBUM plus the source's real
 * album cover (Kugou union_cover / Kuwo pic / Migu img, JPEG or PNG only -
 * the head unit does not decode WebP pictures). Audio bytes are streamed
 * through untouched; only the metadata head is rewritten.
 */
const fs = require('fs');

const MAX_COVER = 2 * 1024 * 1024;

function imageKind(buf) {
    if (!buf || buf.length < 12) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.toString('ascii', 1, 4) === 'PNG') return 'image/png';
    return null; // webp etc: cluster cannot show it, do not embed
}
function imageSize(buf, mime) {
    try {
        if (mime === 'image/png')
            return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
        let i = 2;
        while (i + 9 < buf.length) {
            if (buf[i] !== 0xff) { i++; continue; }
            const marker = buf[i + 1];
            if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
                return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
            i += 2 + buf.readUInt16BE(i + 2);
        }
    } catch (_) {}
    return { w: 0, h: 0 };
}

/** Candidate cover URLs, own source first, then the same song elsewhere. */
function coverUrls(cand) {
    const out = [];
    [cand].concat((cand && cand.also) || []).forEach(c => {
        if (c && c.cover && out.indexOf(c.cover) < 0) out.push(c.cover);
    });
    return out;
}

/**
 * Fetch the first usable JPEG/PNG cover. Kuwo's pic.web answers with the
 * real image URL as plain text, so a text body that looks like a URL is
 * followed once. Returns { buf, mime } or null; never throws.
 */
async function fetchCover(uplink, cand, log) {
    for (const url of coverUrls(cand)) {
        try {
            let r = await uplink.request(url, { maxBody: MAX_COVER, timeoutMs: 15000 });
            let buf = r && r.body;
            if (buf && !imageKind(buf)) {
                const text = buf.toString('utf8').trim();
                if (/^https?:\/\/\S+$/.test(text) && text !== url) {
                    r = await uplink.request(text, { maxBody: MAX_COVER, timeoutMs: 15000 });
                    buf = r && r.body;
                }
            }
            const mime = imageKind(buf);
            if (mime && buf.length > 2000) return { buf, mime };
        } catch (e) {
            if (log) log.warn('[lossless] cover ' + url + ': ' + (e.message || e));
        }
    }
    return null;
}

/* ---------------- FLAC retag ---------------- */
function flacComment(meta) {
    const vendor = Buffer.from('online_lossless', 'utf8');
    const fields = [];
    [['TITLE', meta.title], ['ARTIST', meta.artist], ['ALBUM', meta.album]].forEach(pair => {
        if (pair[1]) fields.push(Buffer.from(pair[0] + '=' + pair[1], 'utf8'));
    });
    const parts = [];
    const head = Buffer.alloc(8);
    head.writeUInt32LE(vendor.length, 0);
    head.writeUInt32LE(fields.length, 4);
    parts.push(head.slice(0, 4), vendor, head.slice(4, 8));
    fields.forEach(f => {
        const len = Buffer.alloc(4);
        len.writeUInt32LE(f.length, 0);
        parts.push(len, f);
    });
    return Buffer.concat(parts);
}
function flacPicture(cover) {
    const size = imageSize(cover.buf, cover.mime);
    const mime = Buffer.from(cover.mime, 'ascii');
    const desc = Buffer.from('Cover', 'utf8');
    const head = Buffer.alloc(4 + 4 + mime.length + 4 + desc.length + 16 + 4);
    let o = 0;
    head.writeUInt32BE(3, o); o += 4;                    // front cover
    head.writeUInt32BE(mime.length, o); o += 4;
    mime.copy(head, o); o += mime.length;
    head.writeUInt32BE(desc.length, o); o += 4;
    desc.copy(head, o); o += desc.length;
    head.writeUInt32BE(size.w || 0, o); o += 4;
    head.writeUInt32BE(size.h || 0, o); o += 4;
    head.writeUInt32BE(24, o); o += 4;                   // colour depth
    head.writeUInt32BE(0, o); o += 4;                    // indexed colours
    head.writeUInt32BE(cover.buf.length, o);
    return Buffer.concat([head, cover.buf]);
}
function flacBlock(type, body, last) {
    const head = Buffer.alloc(4);
    head[0] = (last ? 0x80 : 0) | type;
    head.writeUIntBE(body.length, 1, 3);
    return Buffer.concat([head, body]);
}
/** Parse FLAC metadata blocks; returns { blocks:[{type,body}], audioAt }. */
function readFlacHead(file) {
    const fd = fs.openSync(file, 'r');
    try {
        const magic = Buffer.alloc(4);
        if (fs.readSync(fd, magic, 0, 4, 0) !== 4 || magic.toString('ascii') !== 'fLaC')
            throw new Error('not FLAC');
        const blocks = [];
        let at = 4, last = false;
        while (!last) {
            const head = Buffer.alloc(4);
            if (fs.readSync(fd, head, 0, 4, at) !== 4) throw new Error('truncated FLAC head');
            last = !!(head[0] & 0x80);
            const type = head[0] & 0x7f;
            const len = head.readUIntBE(1, 3);
            if (len > 16 * 1024 * 1024) throw new Error('FLAC block too large');
            const body = Buffer.alloc(len);
            if (len && fs.readSync(fd, body, 0, len, at + 4) !== len)
                throw new Error('truncated FLAC block');
            blocks.push({ type, body });
            at += 4 + len;
        }
        return { blocks, audioAt: at };
    } finally { fs.closeSync(fd); }
}
function streamRest(file, from, tmp, head) {
    return new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(tmp);
        ws.on('error', reject);
        ws.write(head, err => {
            if (err) return reject(err);
            const rs = fs.createReadStream(file, { start: from });
            rs.on('error', reject);
            rs.pipe(ws);
            ws.on('finish', resolve);
        });
    });
}
async function retagFlac(file, meta, cover) {
    const parsed = readFlacHead(file);
    const keep = parsed.blocks.filter(b => b.type !== 4 && b.type !== 6); // drop old comment/picture
    if (!keep.length || keep[0].type !== 0) throw new Error('FLAC has no STREAMINFO');
    const blocks = [keep[0],
        { type: 4, body: flacComment(meta) }];
    if (cover) blocks.push({ type: 6, body: flacPicture(cover) });
    keep.slice(1).forEach(b => blocks.push(b));
    const head = Buffer.concat([Buffer.from('fLaC', 'ascii')].concat(
        blocks.map((b, i) => flacBlock(b.type, b.body, i === blocks.length - 1))));
    const tmp = file + '.tag';
    await streamRest(file, parsed.audioAt, tmp, head);
    fs.renameSync(tmp, file);
}

/* ---------------- MP3 (ID3v2.3) retag ---------------- */
function id3Text(id, text) {
    const body = Buffer.concat([Buffer.from([1, 0xff, 0xfe]),
        Buffer.from(String(text), 'utf16le')]);
    const head = Buffer.alloc(10);
    head.write(id, 0, 'ascii');
    head.writeUInt32BE(body.length, 4);
    return Buffer.concat([head, body]);
}
function id3Picture(cover) {
    const body = Buffer.concat([Buffer.from([0]), Buffer.from(cover.mime, 'ascii'),
        Buffer.from([0, 3, 0]), cover.buf]);
    const head = Buffer.alloc(10);
    head.write('APIC', 0, 'ascii');
    head.writeUInt32BE(body.length, 4);
    return Buffer.concat([head, body]);
}
async function retagMp3(file, meta, cover) {
    const fd = fs.openSync(file, 'r');
    let audioAt = 0;
    try {
        const head = Buffer.alloc(10);
        if (fs.readSync(fd, head, 0, 10, 0) === 10 && head.toString('ascii', 0, 3) === 'ID3') {
            const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) |
                ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
            audioAt = 10 + size + ((head[5] & 0x10) ? 10 : 0);
        }
    } finally { fs.closeSync(fd); }
    const frames = [];
    if (meta.title) frames.push(id3Text('TIT2', meta.title));
    if (meta.artist) frames.push(id3Text('TPE1', meta.artist));
    if (meta.album) frames.push(id3Text('TALB', meta.album));
    if (cover) frames.push(id3Picture(cover));
    const body = Buffer.concat(frames);
    const head = Buffer.alloc(10);
    head.write('ID3', 0, 'ascii');
    head[3] = 3; // v2.3
    head[6] = (body.length >> 21) & 0x7f;
    head[7] = (body.length >> 14) & 0x7f;
    head[8] = (body.length >> 7) & 0x7f;
    head[9] = body.length & 0x7f;
    const tmp = file + '.tag';
    await streamRest(file, audioAt, tmp, Buffer.concat([head, body]));
    fs.renameSync(tmp, file);
}

/** Retag by extension; throws on failure (caller keeps playing anyway). */
async function retag(file, meta, cover) {
    if (/\.mp3$/i.test(file)) return retagMp3(file, meta, cover);
    return retagFlac(file, meta, cover);
}

module.exports = { fetchCover, coverUrls, retag, imageKind, imageSize,
    readFlacHead, MAX_COVER };
