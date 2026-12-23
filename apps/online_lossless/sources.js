'use strict';
/*
 * Kugou / Kuwo / Migu true-FLAC search + download-link resolution.
 * Ported from the Vitrine multi-source chain (SLMultiSources), which was
 * verified on the phone: Kugou anonymous device registration (RSA+AES+MD5),
 * Kuwo plain GET with VIP-placeholder rejection, Migu PQ link -> FLAC path
 * derivation. Every download still has to pass verifyFlac() on its bytes:
 * MP3, encrypted containers (.kgm/.mflac) and preview clips are rejected.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createController } = require('./uplink');
const { thresholdBytes } = require('./progressive');

const esc = s => encodeURIComponent(String(s)).replace(/[!''()*]/g,
    c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const qs = p => Object.keys(p).sort().map(k => esc(k) + '=' + esc(p[k] === undefined ? '' : p[k])).join('&');
const md5hex = s => crypto.createHash('md5').update(s, 'utf8').digest('hex');
const str = v => (v === undefined || v === null ? '' : String(v));
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const arr = v => (Array.isArray(v) ? v : []);
const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/* ---------------- matching ---------------- */
const VERSION_WORDS = ['live', 'remix', 'dj', 'cover', '伴奏', '现场', '翻唱', '纯音乐', 'karaoke'];
function matchKey(s) {
    return String(s || '').toLowerCase().replace(/[\s!-/:-@\[-`{-~，。、；：？！·…—「」『』《》〈〉【】（）［］｛｝“”‘’～￥]+/g, '');
}
function sameArtist(a, b) {
    const ka = matchKey(a), kb = matchKey(b);
    if (!ka || !kb) return true;
    if (ka.indexOf(kb) >= 0 || kb.indexOf(ka) >= 0) return true;
    // "JJ Lin" vs "林俊杰": different scripts, cannot compare - title+duration decide
    const latin = s => /^[\x20-\x7e]+$/.test(String(s || ''));
    return latin(a) !== latin(b) && !/[a-z]/i.test(latin(a) ? b : a);
}
function fits(cand, title, artist, duration) {
    if (!cand) return false;
    const ct = String(cand.title || '').toLowerCase(), tt = String(title || '').toLowerCase();
    for (const w of VERSION_WORDS) if (ct.indexOf(w) >= 0 && tt.indexOf(w) < 0) return false;
    const kct = matchKey(cand.title), ktt = matchKey(title);
    if (!ktt || kct.indexOf(ktt) < 0) return false;
    if (artist && cand.artist && !sameArtist(cand.artist, artist)) return false;
    if (duration > 0 && cand.duration > 0 && Math.abs(cand.duration - duration) > 8) return false;
    return true;
}

/* ---------------- true-FLAC verification ---------------- */
function verifyFlacHead(head, size, duration) {
    if (!head || head.length < 42 || size < 1000000) return null;
    if (head.toString('ascii', 0, 4) !== 'fLaC') return null;
    const b = head;
    const rate = (b[18] << 12) | (b[19] << 4) | (b[20] >> 4);
    const bits = (((b[20] & 1) << 4) | (b[21] >> 4)) + 1;
    const samples = (b[21] & 0x0f) * 4294967296 + b[22] * 16777216 + b[23] * 65536 + b[24] * 256 + b[25];
    if (rate < 8000 || rate > 384000 || bits < 16) return null;
    if (duration > 0 && samples > 0 && Math.abs(samples / rate - duration) > 4) return null;
    return { bits, rate, seconds: samples > 0 ? samples / rate : 0 };
}
/* FLAC frame CRCs: header CRC-8 (poly 0x07), frame CRC-16 (poly 0x8005).
 * A complete FLAC ends with a whole frame whose CRC-16 matches; a
 * truncated or range-misplaced download does not. Head-only checks let
 * half songs into the cache (chunked transfers have no Content-Length
 * for the uplink to catch), where they then failed on every play. */
const CRC8_TABLE = [], CRC16_TABLE = [];
for (let i = 0; i < 256; i++) {
    let c8 = i, c16 = i << 8;
    for (let k = 0; k < 8; k++) {
        c8 = (c8 & 0x80) ? ((c8 << 1) ^ 0x07) & 0xff : (c8 << 1) & 0xff;
        c16 = (c16 & 0x8000) ? ((c16 << 1) ^ 0x8005) & 0xffff : (c16 << 1) & 0xffff;
    }
    CRC8_TABLE.push(c8); CRC16_TABLE.push(c16);
}
function crc8(buf, from, to) {
    let crc = 0;
    for (let i = from; i < to; i++) crc = CRC8_TABLE[crc ^ buf[i]];
    return crc;
}
function crc16(buf, from, to) {
    let crc = 0;
    for (let i = from; i < to; i++)
        crc = ((crc << 8) ^ CRC16_TABLE[((crc >> 8) ^ buf[i]) & 0xff]) & 0xffff;
    return crc;
}
/** FLAC frame header length at buf[i], or 0 when it is not a valid
 * header (sync, reserved codes and the header CRC-8 all checked). */
function flacFrameHeaderLen(buf, i) {
    if (i + 6 > buf.length) return 0;
    if (buf[i] !== 0xff || (buf[i + 1] & 0xfe) !== 0xf8) return 0;
    const blockCode = buf[i + 2] >> 4, rateCode = buf[i + 2] & 0x0f;
    const chanCode = buf[i + 3] >> 4, bpsCode = (buf[i + 3] >> 1) & 0x07;
    if (!blockCode || rateCode === 15 || chanCode > 10 || bpsCode === 3 ||
        (buf[i + 3] & 1)) return 0;
    // coded frame/sample number: UTF-8 style, 1-7 bytes
    let j = i + 4;
    const lead = buf[j];
    let extra = 0;
    if (!(lead & 0x80)) extra = 0;
    else if ((lead & 0xe0) === 0xc0) extra = 1;
    else if ((lead & 0xf0) === 0xe0) extra = 2;
    else if ((lead & 0xf8) === 0xf0) extra = 3;
    else if ((lead & 0xfc) === 0xf8) extra = 4;
    else if ((lead & 0xfe) === 0xfc) extra = 5;
    else if (lead === 0xfe) extra = 6;
    else return 0;
    j++;
    for (let k = 0; k < extra; k++, j++)
        if (j >= buf.length || (buf[j] & 0xc0) !== 0x80) return 0;
    if (blockCode === 6) j += 1;
    else if (blockCode === 7) j += 2;
    if (rateCode === 12) j += 1;
    else if (rateCode === 13 || rateCode === 14) j += 2;
    if (j >= buf.length) return 0;
    if (crc8(buf, i, j) !== buf[j]) return 0;
    return j + 1 - i;
}
/** True when the file ends with a complete FLAC frame (an ID3v1 tag
 * after the audio is tolerated). Scans the last 2MiB backwards: the
 * real last frame is checked first, false syncs inside it are small. */
function verifyFlacTail(file, size) {
    const ends = [size];
    let fd;
    try {
        fd = fs.openSync(file, 'r');
        if (size > 128) {
            const tag = Buffer.alloc(3);
            if (fs.readSync(fd, tag, 0, 3, size - 128) === 3 &&
                tag.toString('ascii') === 'TAG') ends.push(size - 128);
        }
        for (const end of ends) {
            const win = Math.min(end, 2 * 1024 * 1024);
            const buf = Buffer.alloc(win);
            if (fs.readSync(fd, buf, 0, win, end - win) !== win) continue;
            for (let i = win - 8; i >= 0; i--) {
                if (buf[i] !== 0xff || (buf[i + 1] & 0xfe) !== 0xf8) continue;
                const headLen = flacFrameHeaderLen(buf, i);
                if (!headLen || i + headLen + 2 > win) continue;
                if (crc16(buf, i, win - 2) === buf.readUInt16BE(win - 2))
                    return true;
            }
        }
        return false;
    } catch (_) { return false; }
    finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
}
function verifyFlacFile(file, duration) {
    let fd;
    try {
        const st = fs.statSync(file);
        fd = fs.openSync(file, 'r');
        const head = Buffer.alloc(64);
        const n = fs.readSync(fd, head, 0, 64, 0);
        const info = verifyFlacHead(head.slice(0, n), st.size, duration);
        if (!info) return null;
        return verifyFlacTail(file, st.size) ? info : null;
    } catch (_) { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
}

/* ---------------- ordinary-quality (lossy) verification ---------------- */
// MP3/AAC/Ogg bytes only, big enough for the whole song at >=64kbps:
// VIP placeholder clips and previews fail the size/duration window.
function verifyLossyHead(head, size, duration) {
    if (!head || head.length < 12 || size < 256000) return null;
    const id3 = head.toString('ascii', 0, 3) === 'ID3';
    const sync = head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
    const ftyp = head.toString('ascii', 4, 8) === 'ftyp';
    const ogg = head.toString('ascii', 0, 4) === 'OggS';
    if (!id3 && !sync && !ftyp && !ogg) return null;
    if (duration > 0) {
        const bps = size * 8 / duration;
        if (bps < 48000 || bps > 640000) return null;
    }
    return { bits: 0, rate: 0, seconds: duration || 0 };
}
/* MP3 tail: a complete file ends with a whole Layer III frame (ID3v1
 * tag tolerated). Same truncated-download blind spot as FLAC. Other
 * containers (AAC/Ogg/ftyp) keep the head + bitrate-window check only. */
const MP3_BR_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_BR_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MP3_SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000],
    0: [11025, 12000, 8000] };
function mp3FrameLen(buf, i) {
    if (i + 4 > buf.length) return 0;
    if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) return 0;
    const version = (buf[i + 1] >> 3) & 3, layer = (buf[i + 1] >> 1) & 3;
    if (version === 1 || layer !== 1) return 0; // Layer III only
    const brIdx = buf[i + 2] >> 4, srIdx = (buf[i + 2] >> 2) & 3;
    const pad = (buf[i + 2] >> 1) & 1;
    if (!brIdx || brIdx === 15 || srIdx === 3) return 0;
    const br = (version === 3 ? MP3_BR_V1 : MP3_BR_V2)[brIdx] * 1000;
    const sr = MP3_SR[version][srIdx];
    return Math.floor((version === 3 ? 144 : 72) * br / sr) + pad;
}
function verifyMp3Tail(file, size) {
    const ends = [size];
    let fd;
    try {
        fd = fs.openSync(file, 'r');
        if (size > 128) {
            const tag = Buffer.alloc(3);
            if (fs.readSync(fd, tag, 0, 3, size - 128) === 3 &&
                tag.toString('ascii') === 'TAG') ends.push(size - 128);
        }
        for (const end of ends) {
            const win = Math.min(end, 256 * 1024);
            const buf = Buffer.alloc(win);
            if (fs.readSync(fd, buf, 0, win, end - win) !== win) continue;
            for (let i = win - 4; i >= 0; i--) {
                const len = mp3FrameLen(buf, i);
                if (len > 4 && i + len === win) return true;
            }
        }
        return false;
    } catch (_) { return false; }
    finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
}
function verifyLossyFile(file, duration) {
    let fd;
    try {
        const st = fs.statSync(file);
        fd = fs.openSync(file, 'r');
        const head = Buffer.alloc(64);
        const n = fs.readSync(fd, head, 0, 64, 0);
        const info = verifyLossyHead(head.slice(0, n), st.size, duration);
        if (!info) return null;
        const mp3 = head.toString('ascii', 0, 3) === 'ID3' ||
            (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
        if (mp3 && !verifyMp3Tail(file, st.size)) return null;
        return info;
    } catch (_) { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
}

/** Parse a Content-Range header; null when absent/malformed. Range
 * replies must be checked against the requested interval: a CDN that
 * answers a different interval still returns 206 with the right byte
 * count, and the misplaced bytes used to pass size checks into cache. */
function parseContentRange(header) {
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/.exec(String(header || '').trim());
    if (!m) return null;
    return { start: Number(m[1]), end: Number(m[2]),
        total: m[3] === '*' ? 0 : Number(m[3]) };
}
function rangeMatches(headers, start, end, total) {
    const cr = parseContentRange((headers || {})['content-range']);
    if (!cr || cr.start !== start || cr.end !== end) return false;
    if (total > 0 && cr.total > 0 && cr.total !== total) return false;
    return true;
}

/* ---------------- Kugou ---------------- */
const KG_SECRET = 'LnT6xpN3khm36zse0QzvmgTZ3waWdRSA';
const KG_RSA_PUB = '-----BEGIN PUBLIC KEY-----\n' +
    'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDECi0Np2UR87scwrvTr72L6oO01rBbbBPriSDFPxr3Z5syug0O24QyQO8bg27+0+4kBzTBTBOZ/WWU0WryL1JSXRTXLgFVxtzIY41Pe7lPOgsfTCn5kZcvKhYKJesKnnJDNr5/abvTGf+rHG3YRwsCHcQ08/q6ifSioBszvb3QiwIDAQAB\n' +
    '-----END PUBLIC KEY-----';
function kgSign(params, data) {
    const joined = Object.keys(params).sort().map(k => k + '=' + params[k]).join('');
    return md5hex(KG_SECRET + joined + (data || '') + KG_SECRET);
}
class Kugou {
    constructor(uplink, dataDir, log) {
        this.up = uplink; this.log = log || console;
        this.idFile = path.join(dataDir, 'kugou-id.json');
        this.id = null;
        try { this.id = JSON.parse(fs.readFileSync(this.idFile, 'utf8')); } catch (_) {}
        if (!this.id || !this.id.guid) {
            this.id = { guid: crypto.randomUUID ? crypto.randomUUID() :
                'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
                    const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
                }), dfid: '' };
            this.saveId();
        }
        this.mid = (function (hex) { // hex -> decimal string, no BigInt (car Node 8)
            let dec = '0';
            for (const ch of hex) {
                let carry = parseInt(ch, 16), out = '';
                for (let i = dec.length - 1; i >= 0; i--) {
                    const v = (dec.charCodeAt(i) - 48) * 16 + carry;
                    out = String(v % 10) + out; carry = Math.floor(v / 10);
                }
                while (carry) { out = String(carry % 10) + out; carry = Math.floor(carry / 10); }
                dec = out.replace(/^0+(?=\d)/, '');
            }
            return dec;
        })(md5hex(this.id.guid));
    }
    saveId() { try { fs.writeFileSync(this.idFile, JSON.stringify(this.id)); } catch (_) {} }
    headers(dfid, time, extra) {
        return Object.assign({
            'User-Agent': 'Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi',
            dfid: dfid, mid: this.mid, clienttime: String(time),
            'kg-rc': '1', 'kg-thash': '5d816a0', 'kg-rec': '1',
            'kg-rf': 'B9EDA08A64250DEFFBCADDEE00F8F25F',
        }, extra || {});
    }
    async search(keyword, lossy) {
        const url = 'http://mobilecdn.kugou.com/api/v3/search/song?' + qs({
            format: 'json', keyword, page: 1, pagesize: 30, showtype: 1 });
        const root = obj(await this.up.json(url));
        const info = arr(obj(root.data).info);
        const pool = [];
        for (const item of info) {
            pool.push(item);
            for (const g of arr(obj(item).group)) pool.push(g);
        }
        return pool.map(it => {
            const o = obj(it);
            const cover = str(obj(o.trans_param).union_cover).replace('{size}', '400');
            return { source: '酷狗', title: str(o.songname), artist: str(o.singername),
                album: str(o.album_name), cover: cover.indexOf('http') === 0 ? cover : '',
                duration: num(o.duration), hash: str(o.hash).toLowerCase(),
                hash320: str(o['320hash']).toLowerCase(), size: num(o.filesize),
                sqhash: str(o.sqhash).toLowerCase(), sqsize: num(o.sqfilesize), pay: num(o.pay_type_sq),
                albumId: str(o.album_id) || '0', albumAudioId: str(o.album_audio_id) || '0' };
        }).filter(c => c.title && c.hash &&
                (lossy ? c.size >= 256000 : (c.sqhash && c.sqsize >= 1000000)))
            .sort((a, b) => a.pay - b.pay);
    }
    async register() {
        if (this.id.dfid && this.id.dfid.length > 1) return this.id.dfid;
        // The endpoint frequently answers status:1 with data:[] (no dfid);
        // measured live, roughly half the attempts. Retry until it issues one.
        let lastError = null;
        for (let attempt = 0; attempt < 10; attempt++) {
            try {
                const dfid = await this._registerOnce();
                if (dfid) { this.id.dfid = dfid; this.saveId(); return dfid; }
            } catch (e) { lastError = e; }
            if (attempt < 9) await new Promise(r => setTimeout(r, 250));
        }
        throw lastError || new Error('酷狗注册失败');
    }
    async _registerOnce() {
        const aesKey = crypto.randomBytes(3).toString('hex'); // 6 hex chars
        const keyHash = md5hex(aesKey);
        const encKey = Buffer.from(keyHash.slice(0, 16), 'ascii');
        const encIv = Buffer.from(keyHash.slice(16, 32), 'ascii');
        const device = JSON.stringify({ availableRamSize: 4983533568, availableRomSize: 48114719,
            availableSDSize: 48114717, basebandVer: '', batteryLevel: 100, batteryStatus: 3,
            brand: 'Redmi', buildSerial: 'unknown', device: 'marble', imei: this.id.guid,
            imsi: '', manufacturer: 'Xiaomi', uuid: this.id.guid });
        const cipher = crypto.createCipheriv('aes-128-cbc', encKey, encIv);
        const body = Buffer.concat([cipher.update(device, 'utf8'), cipher.final()]).toString('base64');
        const p = crypto.publicEncrypt({ key: KG_RSA_PUB, padding: crypto.constants.RSA_PKCS1_PADDING },
            Buffer.from(JSON.stringify({ aes: aesKey, uid: 0, token: '' }), 'utf8')).toString('hex');
        const time = Math.floor(Date.now() / 1000);
        const params = { dfid: '-', mid: this.mid, uuid: '-', appid: '3116', clientver: '11440',
            clienttime: String(time), part: '1', platid: '1', p };
        params.signature = kgSign(params, body);
        const r = await this.up.request('https://userservice.kugou.com/risk/v2/r_register_dev?' + qs(params),
            { method: 'POST', headers: this.headers('-', time), body, maxBody: 1024 * 1024 });
        // The register endpoint answers with RAW AES ciphertext bytes
        // (application/octet-stream, 48/80 bytes), not base64 text.
        // Decoding it as utf8 then base64 corrupts the bytes and the
        // decipher dies with "data not multiple of block length"
        // (car: error:0606508A:digital envelope routines...).
        const raw = Buffer.isBuffer(r.body) ? r.body : Buffer.from(String(r.body || ''), 'utf8');
        let text = raw.toString('utf8').replace(/^\s+/, '');
        if (text[0] !== '{') {
            const decrypt = buf => {
                const decipher = crypto.createDecipheriv('aes-128-cbc', encKey, encIv);
                decipher.setAutoPadding(false);
                let plain = Buffer.concat([decipher.update(buf), decipher.final()]);
                const pad = plain[plain.length - 1];
                if (pad > 0 && pad <= 16) plain = plain.slice(0, plain.length - pad);
                return plain.toString('utf8');
            };
            const candidates = [];
            if (raw.length && raw.length % 16 === 0) candidates.push(raw);
            const b64 = Buffer.from(text.trim(), 'base64');
            if (b64.length && b64.length % 16 === 0 && !candidates.length) candidates.push(b64);
            text = '';
            for (const buf of candidates) {
                try {
                    const plain = decrypt(buf).replace(/^\s+/, '');
                    if (plain[0] === '{') { text = plain; break; }
                } catch (_) {}
            }
            if (!text) return '';
        }
        let parsed = null;
        try { parsed = JSON.parse(text); } catch (_) { return ''; }
        return str(obj(obj(parsed).data).dfid);
    }
    async links(cand, mode, retried) {
        const dfid = await this.register();
        const time = Math.floor(Date.now() / 1000);
        const hash = mode === '320' ? cand.hash320 : (mode === '128' ? cand.hash : (cand.sqhash || cand.hash));
        const params = { dfid, mid: this.mid, uuid: '-', appid: '3116', clientver: '11440',
            clienttime: String(time), album_id: cand.albumId, area_code: '1',
            hash,
            ssa_flag: 'is_fromtrack', version: '11436', page_id: '967177915',
            quality: mode || 'flac',
            album_audio_id: cand.albumAudioId, behavior: 'play', pid: '411', cmd: '26',
            pidversion: '3001', IsFreePart: '0', ppage_id: '356753938,823673182,967485191',
            cdnBackup: '1', kcard: '0', module: '',
            key: md5hex(hash + '185672dd44712f60bb1736df5a377e82' + '3116' + this.mid + '0') };
        params.signature = kgSign(params, '');
        const root = obj(await this.up.json('https://gateway.kugou.com/v5/url?' + qs(params),
            { headers: this.headers(dfid, time, { 'x-router': 'trackercdn.kugou.com' }) }));
        const want = !mode || mode === 'flac' ? 'flac' : 'mp3';
        if (num(root.status) !== 1) {
            // Cached dfid may have been invalidated: re-register once.
            if (!retried) { this.id.dfid = ''; this.saveId(); return this.links(cand, mode, true); }
            return [];
        }
        if (str(root.extName).toLowerCase() !== want) return [];
        return arr(root.url).map(str).filter(Boolean);
    }
    async linksLossy(cand) {
        if (cand.hash320) {
            const hi = await this.links(cand, '320');
            if (hi.length) return hi;
        }
        return this.links(cand, '128');
    }
}

/* ---------------- Kuwo ---------------- */
class Kuwo {
    constructor(uplink) { this.up = uplink; }
    async search(keyword, lossy) {
        const url = 'https://search.kuwo.cn/r.s?' + qs({ client: 'kt', all: keyword, pn: 0, rn: 30,
            uid: '221260053', ver: 'kwplayer_ar_99.99.99.99', vipver: 1, ft: 'music', cluster: 0,
            strategy: 2012, encoding: 'utf8', rformat: 'json', vermerge: 1, mobi: 1,
            issubtitle: 1, show_copyright_off: 1, newver: 1 });
        const root = obj(await this.up.json(url));
        return arr(root.abslist).map(it => {
            const o = obj(it);
            const rid = str(o.DC_TARGETID) || str(o.MUSICRID).replace(/^MUSIC_/, '');
            return { source: '酷我', title: str(o.NAME) || str(o.SONGNAME),
                artist: str(o.ARTIST).replace(/\\u0026/g, '&'), duration: num(o.DURATION),
                album: str(o.ALBUM),
                cover: rid ? 'https://artistpicserver.kuwo.cn/pic.web?corp=kuwo&type=rid_pic&pictype=500&size=500&rid=' + rid : '',
                rid, minfo: str(o.MINFO) || str(o.N_MINFO) };
        }).filter(c => c.title && c.rid && (lossy || c.minfo.indexOf('format:flac') >= 0));
    }
    async links(cand) { return this.linksBr(cand, ['2000kflac', '4000kflac'], 'flac'); }
    async linksLossy(cand) { return this.linksBr(cand, ['320kmp3', '128kmp3'], 'mp3'); }
    async linksBr(cand, brs, format) {
        const user = 'C_APK_guanwang_' + Date.now() + '000000' + Math.floor(Math.random() * 1000000);
        const out = [];
        for (const br of brs) {
            const url = 'https://changenotice.kuwo.cn/mobi.s?' + qs({ f: 'web',
                source: 'kwplayer_ar_9.2.2.1', from: 'PC', type: 'convert_url_with_sign',
                surl: 1, br, rid: cand.rid, user });
            const data = obj(obj(await this.up.json(url)).data);
            // VIP songs silently degrade to a placeholder MP3: reject it here,
            // verifyFlac would reject the bytes anyway.
            if (str(data.format).toLowerCase() !== format) continue;
            if (num(data.bitrate) < (format === 'flac' ? 1000 : 64)) continue;
            if (data.rid !== undefined && str(data.rid) !== cand.rid) continue;
            if (cand.duration > 0 && num(data.duration) > 0 &&
                Math.abs(num(data.duration) - cand.duration) > 2) continue;
            const link = str(data.surl) || str(data.url);
            if (link && link !== 'None') out.push(link);
        }
        return out;
    }
}

/* ---------------- Migu ---------------- */
const MIGU_HEADERS = { appid: 'h5', channel: '014X031', subchannel: '014X031',
    platform: 'H5', ua: 'Android_migu', version: '6.8.8', referer: 'https://music.migu.cn/' };
class Migu {
    constructor(uplink) { this.up = uplink; }
    async search(keyword, lossy) {
        const url = 'https://app.u.nf.migu.cn/pc/resource/song/item/search/v1.0?' +
            qs({ text: keyword, pageNo: 1, pageSize: 20 });
        const root = await this.up.json(url, { headers: MIGU_HEADERS });
        return arr(root).map(it => {
            const o = obj(it);
            const formats = arr(o.audioFormats).map(f => str(obj(f).formatType));
            const singers = arr(o.singerList).map(s => str(obj(s).name)).filter(Boolean);
            const img = str(o.img2) || str(o.img1) || str(o.img3);
            return { source: '咪咕', title: str(o.songName), album: str(o.album),
                cover: img ? (img[0] === '/' ? 'https://d.musicapp.migu.cn' + img : img) : '',
                artist: singers.join('、') || str(o.songName), duration: num(o.duration),
                resourceType: str(o.resourceType) || '2', copyrightId: str(o.copyrightId),
                contentId: str(o.contentId), lossless: formats.indexOf('SQ') >= 0 || formats.indexOf('ZQ24') >= 0 };
        }).filter(c => c.title && c.contentId && (lossy || c.lossless));
    }
    async links(cand) {
        const url = 'https://app.c.nf.migu.cn/MIGUM3.0/strategy/pc/listen/v1.0?' + qs({
            resourceType: cand.resourceType, copyrightId: cand.copyrightId,
            contentId: cand.contentId, toneFlag: 'PQ' });
        const data = obj(obj(await this.up.json(url, { headers: MIGU_HEADERS })).data);
        const link = str(data.url);
        const m = /\/MP3_128_16_Stero\/([^/?]+)\.mp3/.exec(link);
        if (!m) return [];
        let base = link.slice(0, m.index)
            .replace('/标清高清', '')
            .replace('/%E6%A0%87%E6%B8%85%E9%AB%98%E6%B8%85', '');
        const dir = encodeURIComponent('歌曲下载');
        return [base + '/' + dir + '/flac_24bit/' + m[1] + '.flac',
                base + '/' + dir + '/flac/' + m[1] + '.flac'];
    }
    async linksLossy(cand) {
        for (const toneFlag of ['HQ', 'PQ']) {
            const url = 'https://app.c.nf.migu.cn/MIGUM3.0/strategy/pc/listen/v1.0?' + qs({
                resourceType: cand.resourceType, copyrightId: cand.copyrightId,
                contentId: cand.contentId, toneFlag });
            const data = obj(obj(await this.up.json(url, { headers: MIGU_HEADERS })).data);
            const link = str(data.url);
            if (/\.mp3(\?|$)/i.test(link)) return [link];
        }
        return [];
    }
}

/* ---------------- Xinghai (LX aggregation backend) ---------------- */
/*
 * Fourth source, link resolution only: the LX "星海聚合" backend
 * (yy.kxwa.top) hands out official-CDN FLAC links for VIP songs the
 * anonymous three-source chain cannot reach (verified live 2026-12-23:
 * 浅影阿《探故知》pay_type_sq=3 -> fsandroid.tx.kugou.com true FLAC).
 * Protocol ported from the readable LX merged source (jiaru1/yinyueyuan
 * v1.0.5, xinghai v3.2.23): GET /lx/api/token.php?device_id= -> data.token
 * (5 min server TTL), then GET /lx/api/?source=kg|kw|migu&quality=flac&...
 * with X-Token. Only kg/kw/mg are used (QQ/NetEase stay out). The bytes
 * still go through verifyFlacFile/tail checks like every other source;
 * a dead backend just falls back to domestic lossy.
 */
const XINGHAI_HOST = 'https://yy.kxwa.top';
const XINGHAI_BUDGET_MS = 8000;
class Xinghai {
    constructor(uplink, log) {
        this.up = uplink; this.log = log || console;
        this.deviceId = 'lx-online-' + Math.random().toString(36).slice(2, 8) +
            Date.now().toString(36).slice(-4);
        this.token = ''; this.tokenAt = 0; this.tokenPromise = null;
    }
    params(cand) {
        if (!cand) return null;
        if (cand.source === '酷狗') {
            const mainHash = cand.sqhash || cand.hash;
            if (!mainHash) return null;
            return { source: 'kg', quality: 'flac',
                songmid: cand.albumAudioId || '', albumId: cand.albumId || '',
                mainHash };
        }
        if (cand.source === '酷我') {
            if (!cand.rid) return null;
            return { source: 'kw', name: cand.title || '',
                singer: cand.artist || '', songmid: cand.rid,
                interval: cand.duration || '', albumName: cand.album || '',
                quality: 'flac' };
        }
        if (cand.source === '咪咕') {
            if (!cand.contentId) return null;
            return { source: 'migu', name: cand.title || '',
                singer: cand.artist || '', songmid: cand.contentId,
                interval: cand.duration || '', albumName: cand.album || '',
                quality: 'flac' };
        }
        return null;
    }
    async _json(url, headers, deadline, controller) {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error('星海取链超时');
        const r = await this.up.request(url, { headers, controller,
            timeoutMs: left, maxBody: 1024 * 1024 });
        let body = null;
        try { body = JSON.parse(r.body.toString('utf8')); } catch (_) {}
        return { status: r.status, body: obj(body) };
    }
    async _fetchToken(deadline, controller) {
        const r = await this._json(XINGHAI_HOST + '/lx/api/token.php?device_id=' +
            encodeURIComponent(this.deviceId),
            { 'User-Agent': 'lx-music', 'X-Client': 'YYMusicSource/v1.0.0 (Android)' },
            deadline, controller);
        const tk = str(obj(r.body.data).token);
        if (tk) { this.token = tk; this.tokenAt = Date.now(); }
        return tk;
    }
    async _token(deadline, controller, force) {
        if (!force && this.token && Date.now() - this.tokenAt < 4 * 60 * 1000)
            return this.token;
        if (!this.tokenPromise) {
            this.tokenPromise = this._fetchToken(deadline, controller)
                .catch(() => '');
        }
        let tk = '';
        try { tk = await this.tokenPromise; } catch (_) { tk = ''; }
        this.tokenPromise = null;
        if (!tk && Date.now() < deadline) // one retry, per live flakiness
            tk = await this._fetchToken(deadline, controller).catch(() => '');
        return tk || this.token;
    }
    /** Resolve one candidate to a FLAC URL, or '' (never throws). */
    async link(cand, deadline, controller) {
        const params = this.params(cand);
        if (!params) return '';
        try {
            let token = await this._token(deadline, controller, false);
            if (!token) return '';
            const url = XINGHAI_HOST + '/lx/api/?' + qs(params);
            const headers = tk => ({ 'User-Agent': 'Mozilla/5.0', 'X-Token': tk,
                'X-Client': 'YYMusicSource/v1.0.0 (Android)' });
            let r = await this._json(url, headers(token), deadline, controller);
            const auth = obj(r.body.auth);
            if (auth.tk_mismatch === true || auth.device_id === 'untrusted-token' ||
                    auth.tk_error) {
                this.token = ''; this.tokenAt = 0;
                token = await this._token(deadline, controller, true);
                if (!token) return '';
                r = await this._json(url, headers(token), deadline, controller);
            }
            if (r.status !== 200 || num(r.body.code) !== 200) return '';
            const direct = str(r.body.url);
            if (/^https?:\/\//.test(direct)) return direct;
            const data = obj(r.body.data);
            let dataUrl = str(data.url);
            if (/^https?:\/\//.test(dataUrl)) {
                if (data.key && !/[?&]key=/.test(dataUrl))
                    dataUrl += (dataUrl.indexOf('?') >= 0 ? '&' : '?') +
                        'key=' + encodeURIComponent(data.key);
                return dataUrl;
            }
            const sourceUrl = str(data.source_url);
            return /^https?:\/\//.test(sourceUrl) ? sourceUrl : '';
        } catch (e) {
            if (controller && controller.cancelled) throw e;
            this.log.warn('[lossless] 星海取链: ' + (e.message || e));
            return '';
        }
    }
}

/* ---------------- chain ---------------- */
class Sources {
    constructor(uplink, dataDir, log) {
        this.up = uplink; this.log = log || console;
        this.kugou = new Kugou(uplink, dataDir, log);
        this.kuwo = new Kuwo(uplink);
        this.migu = new Migu(uplink);
        this.xinghai = new Xinghai(uplink, log);
        this.byName = { '酷狗': this.kugou, '酷我': this.kuwo, '咪咕': this.migu };
        this.inflight = {}; // destFile -> promise: prefetch vs tap-to-play
    }
    /** Search all three; merged, de-duplicated by title+artist+duration.
     * Each source gets its own deadline: one hanging source (uplink
     * socket timeout is 25 s + 9 s DNS) used to block results the other
     * two already returned. Partial results beat a long blank wait.
     * All three failing is an error, not "没有找到无损". */
    async search(keyword, lossy, timeoutMs) {
        const names = ['酷狗', '酷我', '咪咕'];
        const budget = timeoutMs || 8000;
        let failures = 0, firstError = null;
        const settled = await Promise.all(names.map(async name => {
            try {
                return await Promise.race([
                    this.byName[name].search(keyword, lossy),
                    new Promise((_, reject) => setTimeout(
                        () => reject(new Error(name + '搜索超时')), budget)),
                ]);
            } catch (e) {
                failures++;
                if (!firstError) firstError = e;
                this.log.warn('[lossless] ' + name + ' search: ' + (e.message || e));
                return [];
            }
        }));
        if (failures === names.length) throw firstError || new Error('搜索失败');
        const seen = new Map(), out = [];
        settled.forEach(list => (list || []).forEach(c => {
            if (!c || !c.title) return;
            const key = matchKey(c.title) + '|' + matchKey(c.artist) + '|' + Math.round(c.duration / 4);
            if (seen.has(key)) { seen.get(key).also.push(c); return; }
            c.also = [];
            seen.set(key, c); out.push(c);
        }));
        return out.slice(0, 40);
    }
    _verifyHead(part, total, duration, lossy) {
        let fd;
        try {
            const st = fs.statSync(part);
            fd = fs.openSync(part, 'r');
            const head = Buffer.alloc(64);
            const n = fs.readSync(fd, head, 0, 64, 0);
            if (lossy) {
                // Prefix alone fails the whole-song bitrate window; judge
                // the magic against the expected full size.
                const expected = total > 0 ? total :
                    (duration > 0 ? duration * 16000 : st.size);
                return verifyLossyHead(head.slice(0, n), expected, duration);
            }
            return verifyFlacHead(head.slice(0, n), total > 0 ? total : st.size, duration);
        } catch (_) { return null; }
        finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
    }
    /**
     * Download one URL to part.
     * Foreground (opts.streaming): sequential prefix first, verify the
     * head, fire opts.onReady({partFile,bytes,total,info,contiguous})
     * once the buffer threshold is on disk, then fetch the remainder in
     * parallel Range chunks (contiguous stays at the prefix until the
     * file completes). Without Range support the whole file streams
     * sequentially and onReady fires from progress (contiguous = got).
     * Background/prefetch keeps the old 4-way parallel behaviour.
     * onProgress(source, got, total, contiguousBytes).
     */
    async _downloadUrl(link, part, headers, source, onProgress, opts, controller, duration, lossy) {
        opts = opts || {};
        let threshold = 0;
        const progress = (got, total, contiguous) => {
            if (onProgress) onProgress(source, got, total, contiguous, threshold);
        };
        const cancelled = () => controller && controller.cancelled;
        let total = 0;
        try {
            const probe = await this.up.request(link, {
                headers: Object.assign({}, headers, { Range: 'bytes=0-0' }),
                timeoutMs: 15000, maxBody: 64 * 1024, controller });
            const m = /bytes\s+0-0\/(\d+)/.exec(
                String((probe.headers || {})['content-range'] || ''));
            if (probe.status === 206 && m) total = Number(m[1]);
        } catch (e) {
            if (cancelled() || (e && e.code === 'CANCELLED')) throw e;
            total = 0; // range refused/ignored: plain stream below
        }
        const kind = lossy ? 'lossy' : 'flac';
        threshold = thresholdBytes(kind, total, duration);
        if (opts.streaming && total > threshold) {
            // Parallel prefix chunks first (a single-thread prefix on a
            // slow hotspot was the whole wait), then parallel remainder
            // into the same .part (snapshot copy is independent, see
            // progressive.js). Contiguous stays 0 until the prefix is
            // whole: chunk bytes have holes and cannot snapshot.
            try {
                await this._downloadRanges(link, part, headers, total,
                    got => progress(got, total, 0), controller, 0, threshold);
            } catch (e) {
                if (cancelled() || (e && e.code === 'CANCELLED')) throw e;
                // Parallel prefix failed (CDN chokes on concurrent
                // ranges?): one sequential prefix attempt before giving
                // up on this link.
                this.log.warn('[lossless] parallel prefix failed, sequential retry: ' +
                    (e.message || e));
                const ws = fs.createWriteStream(part);
                const done = new Promise((resolve, reject) => {
                    ws.on('finish', resolve); ws.on('error', reject);
                });
                done.catch(() => {});
                let r;
                try {
                    r = await this.up.request(link, {
                        headers: Object.assign({}, headers,
                            { Range: 'bytes=0-' + (threshold - 1) }),
                        streamTo: ws, timeoutMs: 120000, controller,
                        maxBody: threshold + 1024,
                        onProgress: n => progress(n, total, 0) });
                    ws.end(); await done;
                } catch (e2) {
                    try { ws.destroy(); } catch (_) {}
                    throw e2;
                }
                if (r.status === 200 && r.bytes >= total) return; // Range ignored, whole file landed
                if (r.status !== 206 || r.bytes !== threshold ||
                    !rangeMatches(r.headers, 0, threshold - 1, total))
                    throw new Error('前缀下载不完整 ' + r.bytes + '/' + threshold);
            }
            const info = this._verifyHead(part, total, duration, lossy);
            if (!info) throw new Error(lossy ? '不是完整歌曲' : '不是真无损');
            progress(threshold, total, threshold);
            if (opts.onReady) {
                try {
                    opts.onReady({ partFile: part, bytes: threshold, total, source,
                        info, contiguous: threshold, mode: 'range' });
                } catch (e) { this.log.warn('[lossless] onReady: ' + (e.message || e)); }
            }
            await this._downloadRanges(link, part, headers, total,
                (got, t) => progress(got, t, threshold), controller, threshold);
            return;
        }
        if (!opts.streaming && total >= 4 * 1024 * 1024) {
            try {
                await this._downloadRanges(link, part, headers, total,
                    (got, t) => progress(got, t, 0), controller, 0);
                return;
            } catch (e) {
                if (cancelled() || (e && e.code === 'CANCELLED')) throw e;
                this.log.warn('[lossless] ranged download failed, plain retry: ' +
                    (e.message || e));
                try { fs.unlinkSync(part); } catch (_) {}
            }
        }
        // Sequential stream (also the streaming path when Range/total is
        // unavailable): prefix is contiguous, ready fires mid-download.
        const ws = fs.createWriteStream(part);
        const done = new Promise((resolve, reject) => {
            ws.on('finish', resolve); ws.on('error', reject);
        });
        done.catch(() => {});
        let ready = false;
        try {
            const r = await this.up.request(link, { headers, streamTo: ws,
                timeoutMs: 180000, maxBody: 300 * 1024 * 1024, controller,
                onProgress: (got, t) => {
                    const tot = t || total;
                    progress(got, tot, got);
                    if (opts.streaming && !ready && opts.onReady &&
                        got >= threshold && (!tot || tot > threshold)) {
                        const info = this._verifyHead(part, tot, duration, lossy);
                        if (info) {
                            ready = true;
                            try {
                                opts.onReady({ partFile: part, bytes: got, source,
                                    total: tot, info, contiguous: got,
                                    mode: 'sequential' });
                            } catch (e) {
                                this.log.warn('[lossless] onReady: ' + (e.message || e));
                            }
                        }
                    }
                } });
            ws.end(); await done;
            if (r.status < 200 || r.status >= 300) throw new Error('HTTP ' + r.status);
        } catch (e) {
            try { ws.destroy(); } catch (_) {}
            throw e;
        }
    }
    async _downloadRanges(link, part, headers, total, progress, controller, startOffset, endOffset) {
        const from = startOffset || 0;
        const to = endOffset && endOffset > from ? Math.min(endOffset, total) : total;
        const remaining = to - from;
        // 256KiB floor per chunk so a ~1MiB prefix still splits 4 ways.
        const CHUNKS = Math.max(1, Math.min(4, Math.floor(remaining / (256 * 1024)) || 1));
        if (!from) fs.writeFileSync(part, '');
        const fd = fs.openSync(part, 'r+');
        try { fs.ftruncateSync(fd, total); } finally { fs.closeSync(fd); }
        const got = new Array(CHUNKS).fill(0);
        const report = () => progress(from + got.reduce((a, b) => a + b, 0), total);
        const chunk = async i => {
            const start = from + Math.floor(remaining * i / CHUNKS);
            const end = from + Math.floor(remaining * (i + 1) / CHUNKS) - 1;
            let lastError = null;
            for (let attempt = 0; attempt < 2; attempt++) {
                if (controller && controller.cancelled) {
                    const e = new Error('已取消'); e.code = 'CANCELLED'; throw e;
                }
                got[i] = 0;
                const ws = fs.createWriteStream(part, { flags: 'r+', start });
                const done = new Promise((resolve, reject) => {
                    ws.on('finish', resolve); ws.on('error', reject);
                });
                done.catch(() => {});
                try {
                    const r = await this.up.request(link, {
                        headers: Object.assign({}, headers,
                            { Range: 'bytes=' + start + '-' + end }),
                        streamTo: ws, timeoutMs: 120000, controller,
                        maxBody: (end - start + 1) + 1024,
                        onProgress: n => { got[i] = n; report(); } });
                    ws.end(); await done;
                    if (r.status !== 206) throw new Error('HTTP ' + r.status);
                    if (!rangeMatches(r.headers, start, end, total))
                        throw new Error('分片区间不符 ' +
                            ((r.headers || {})['content-range'] || '无 Content-Range'));
                    if (r.bytes !== end - start + 1)
                        throw new Error('分片不完整 ' + r.bytes + '/' + (end - start + 1));
                    got[i] = r.bytes; report();
                    return;
                } catch (e) {
                    lastError = e;
                    try { ws.destroy(); } catch (_) {}
                    if (controller && controller.cancelled) throw e;
                }
            }
            throw lastError || new Error('分片下载失败');
        };
        const indexes = [];
        for (let i = 0; i < CHUNKS; i++) indexes.push(i);
        await Promise.all(indexes.map(chunk));
        if (fs.statSync(part).size !== total) throw new Error('下载不完整');
    }
    /** Cancel the in-flight download to destFile, if any. */
    cancel(destFile) {
        const job = this.inflight[destFile];
        if (job && job.controller) job.controller.cancel();
    }
    /**
     * Download a candidate to destFile, trying its own source first, then
     * the same song from the other sources. Only bytes passing the full
     * verify count for the cache; streaming onReady is only a head check.
     * opts: { streaming, background, controller, onReady }.
     * A foreground streaming request preempts a background download of
     * the same file (cancel + restart as streaming) instead of joining
     * a parallel download it cannot play from.
     */
    async download(cand, destFile, onProgress, lossy, opts) {
        opts = opts || {};
        while (this.inflight[destFile]) {
            const existing = this.inflight[destFile];
            if (opts.streaming && !existing.streaming) {
                existing.controller.cancel();
                try { await existing.promise; } catch (_) {}
                continue;
            }
            return existing.promise;
        }
        const controller = opts.controller || createController();
        const job = { controller, streaming: !!opts.streaming, promise: null };
        job.promise = this._download(cand, destFile, onProgress, lossy, opts, controller);
        this.inflight[destFile] = job;
        try { return await job.promise; }
        finally { if (this.inflight[destFile] === job) delete this.inflight[destFile]; }
    }
    async _download(cand, destFile, onProgress, lossy, opts, controller) {
        opts = opts || {};
        const tries = [cand].concat((cand && cand.also) || []).filter(Boolean);
        if (!tries.length) throw new Error(lossy ? '没有有损音源' : '没有无损');
        let lastError = lossy ? '没有有损音源' : '没有无损';
        let readyFired = false;
        const innerOpts = Object.assign({}, opts, {
            onReady: opts.onReady ? ready => {
                if (readyFired) return; // a later link must not restart playback
                readyFired = true;
                opts.onReady(ready);
            } : null,
        });
        const linkSets = await Promise.all(tries.map(async c => {
            try {
                return lossy ? await this.byName[c.source].linksLossy(c)
                             : await this.byName[c.source].links(c);
            } catch (e) {
                lastError = c.source + '：' + (e.message || e);
                return [];
            }
        }));
        // Two rounds when the prefix already fired: the snapshot may be
        // sounding, so a remainder failure retries the FLAC download
        // (onReady stays latched, playback is not restarted) instead of
        // throwing straight into stop-prefix + lossy fallback.
        for (let round = 0; round < 2; round++) {
        if (round > 0) {
            if (!readyFired) break;
            this.log.warn('[lossless] download retry after prefix: ' + lastError);
            if (opts.onDownloadRetry) {
                try { opts.onDownloadRetry(lastError); } catch (_) {}
            }
        }
        for (let i = 0; i < tries.length; i++) {
            const c = tries[i];
            for (const link of linkSets[i]) {
                if (controller && controller.cancelled) {
                    const e = new Error('已取消'); e.code = 'CANCELLED'; throw e;
                }
                const part = destFile + '.part';
                try {
                    const headers = c.source === '咪咕' ? MIGU_HEADERS : {};
                    const dur = c.duration || (cand && cand.duration) || 0;
                    await this._downloadUrl(link, part, headers, c.source,
                        onProgress, innerOpts, controller, dur, lossy);
                    const info = lossy ? verifyLossyFile(part, dur) : verifyFlacFile(part, dur);
                    if (!info) throw new Error(lossy ? '不是完整歌曲' : '不是真无损');
                    fs.renameSync(part, destFile);
                    return { source: c.source, bits: info.bits, rate: info.rate, seconds: info.seconds,
                        bytes: fs.statSync(destFile).size,
                        kind: lossy ? 'lossy' : 'flac' };
                } catch (e) {
                    lastError = c.source + '：' + (e.message || e);
                    try { fs.unlinkSync(part); } catch (_) {}
                    if (controller && controller.cancelled) throw e;
                }
            }
        }
        }
        // Fourth source: Xinghai link resolution, only when the anonymous
        // three-source chain produced no playable FLAC (VIP songs) and no
        // prefix is sounding. Link fetching is budget-capped; any failure
        // falls through to the lossy fallback in main.js, never blocks it.
        if (!lossy && !readyFired && !(controller && controller.cancelled)) {
            if (opts.onXinghai) { try { opts.onXinghai(); } catch (_) {} }
            const deadline = Date.now() + XINGHAI_BUDGET_MS;
            for (const c of tries) {
                if (controller && controller.cancelled) break;
                if (Date.now() >= deadline) break;
                const link = await this.xinghai.link(c, deadline, controller);
                if (!link) continue;
                const part = destFile + '.part';
                try {
                    const dur = c.duration || (cand && cand.duration) || 0;
                    await this._downloadUrl(link, part, {}, '星海',
                        onProgress, innerOpts, controller, dur, false);
                    const info = verifyFlacFile(part, dur);
                    if (!info) throw new Error('不是真无损');
                    fs.renameSync(part, destFile);
                    return { source: '星海·' + c.source, bits: info.bits,
                        rate: info.rate, seconds: info.seconds,
                        bytes: fs.statSync(destFile).size, kind: 'flac' };
                } catch (e) {
                    lastError = '星海：' + (e.message || e);
                    try { fs.unlinkSync(part); } catch (_) {}
                    if (controller && controller.cancelled) throw e;
                }
            }
        }
        throw new Error(lastError);
    }
}

module.exports = { Sources, Xinghai, XINGHAI_BUDGET_MS,
    verifyFlacHead, verifyFlacFile, verifyFlacTail,
    verifyLossyHead, verifyLossyFile, verifyMp3Tail,
    parseContentRange, rangeMatches, crc8, crc16, flacFrameHeaderLen,
    fits, matchKey, MIGU_HEADERS, createController };
