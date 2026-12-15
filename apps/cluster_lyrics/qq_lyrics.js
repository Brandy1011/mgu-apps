'use strict';
/*
* Synchronised lyrics from QQ Music, requested at runtime for the track
* that is playing; the first source the engine asks, Kugou is the
* fallback. Search goes to c.y.qq.com (soso search_for_qq_cp), word-timed
* QRC lyrics to u.y.qq.com (musicu GetPlayLyricInfo, crypt=1/qrc=1) and
* plain line LRC (only when a matched song has no usable QRC) back to
* c.y.qq.com. Nothing is uploaded except the track's title and artist.
*
* A result is only accepted when BOTH title and artist match (after
* Traditional->Simplified and punctuation normalisation; displayed
* lyrics are converted to Simplified in engine.js) and, when both
* lengths are known, the recording lengths agree within 10 s: a wrong
* song's lyrics are worse than none, the engine then tries Kugou.
* Only when that strict pass finds nothing does matchSongs relax, in
* order: bracket-stripped exact title plus a fuzzy artist (separator
* split, bracket aliases, known stage-name aliases, one-character
* difference), then exact title+artist with lengths within 20 s.
* A different singer under the same title is still refused.
*
* QRC decryption: QQ's cipher is DES-shaped but deliberately
* non-standard (S-boxes, key-byte bit order and one PC-2 indexing quirk
* differ from textbook DES), so Node's crypto 3DES cannot decrypt it.
* The tables and round structure below are ported from AMLL's
* packages/lyric/src/formats/eqrc (amll-dev/applemusic-like-lyrics,
* AGPL-3.0; itself migrated from apoint123/qrc-decoder) via the
* EeveeSpotify Swift port (QrcDecrypt.swift). Pipeline: hex cipher ->
* non-standard 3DES ECB, decrypt order D(K3) -> E(K2) -> D(K1) with the
* 24-byte key below -> zlib inflate -> UTF-8 XML carrying the QRC text
* in Lyric_1's LyricContent attribute. QRC word times are absolute ms;
* lines are degraded to the { t, text} shape the engine already uses,
* with the word timings kept alongside as { t, d, text} for later use.
*/
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const lrc = require('./lrc.js');
const { plainTitle} = require('./lrclib.js');
const { toSimplified } = require('./simplify.js');

const SEARCH_HOST = 'c.y.qq.com';
const LYRIC_HOST = 'u.y.qq.com';
const CACHE_DIR = 'qq-lyrics-cache';
const CACHE_MAX = 300;
const NEGATIVE_MS = 24 * 3600 * 1000;
const BUDGET_MS = 15000;
const DURATION_TOLERANCE_MS = 10000;
const MAX_LINES = 2000;
const ID = /^[A-Za-z0-9]{8,48}$/;
const HEADERS = {
'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
'(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
Referer: 'https://y.qq.com/',
};

function parseJson(text) { try { return JSON.parse(text);} catch (_) { return null;}}
function query(fields) {
return Object.keys(fields).filter(k => fields[k]!== '' && fields[k]!= null)
.map(k => encodeURIComponent(k) + '=' + encodeURIComponent(fields[k])).join('&');
}

/** Lowercase, Traditional->Simplified, full-width folded, punctuation and spaces dropped. */
function normalize(text) {
let out = '';
const s = toSimplified(String(text || ''));
for (let i = 0; i < s.length; i++) {
let ch = s[i];
const code = s.charCodeAt(i);
if (code >= 0xFF01 && code <= 0xFF5E) ch = String.fromCharCode(code - 0xFEE0);
out += ch;
}
return out.toLowerCase().replace(/[\s\-_·・.,，。:：;；!！?？'"“”‘’()（）\[\]\/\\|&＆+＋~～*＊]/g, '');
}
function containsEither(a, b) {
return!!a &&!!b && (a.indexOf(b) >= 0 || b.indexOf(a) >= 0);
}

/**
* Artist name variants: the full string plus the parts inside and outside
* parentheses, e.g. 邓寓君(等什么君) -> [邓寓君（等什么君）, 邓寓君, 等什么君].
* Spotify often credits the real name with the stage name in brackets
* while QQ lists only one of them; matching/searching with just the
* concatenated form misses those songs.
*/
function artistAliases(name) {
const s = String(name || '').trim();
if (!s) return [];
const out = [s];
const inside = s.match(/[（(]([^）)]+)[）)]/g) || [];
inside.forEach(part => out.push(part.replace(/[（()）]/g, '').trim()));
const outside = s.replace(/[（(][^）)]*[）)]/g, '').trim();
if (outside) out.push(outside);
return out.filter((v, i) => v && out.indexOf(v) === i);
}

/** One QQ search result -> { name, songmid, singers, intervalMs} or null. */
function songOf(record) {
if (!record || typeof record!== 'object') return null;
const name = record.songname || record.name;
const songmid = record.songmid || record.mid;
if (typeof name!== 'string' ||!name || typeof songmid!== 'string' ||!/^[A-Za-z0-9]+$/.test(songmid))
return null;
let singers = [];
if (Array.isArray(record.singer))
singers = record.singer.map(s => (s && typeof s.name === 'string'? s.name: '')).filter(Boolean);
else if (typeof record.singer === 'string' && record.singer) singers = [record.singer];
const interval = Number(record.interval) || 0;
return { name, songmid, singers, intervalMs: interval > 0? interval * 1000: 0};
}

/** Bracketed segments dropped, 《》-style title quotes unwrapped. */
function stripBrackets(text) {
const s = String(text || '')
.replace(/[《〈「『]([^》〉」』]*)[》〉」』]/g, '$1')
.replace(/[（(\[【][^）)\]】]*[）)\]】]/g, ' ');
return s.trim()? s: String(text || '');
}
/** Title with version/feat/bracket decoration removed, normalised. */
function titleCore(text) {
return normalize(plainTitle(stripBrackets(text))
.replace(/\s*(feat\.?|ft\.?|featuring|with)\s+.*$/i, '')
.replace(/\s*[-—–]\s*[^-—–]*(现场|翻唱|伴奏|纯音乐|钢琴|吉他|remix|live|cover).*$/i, ''));
}
/*
* Known stage-name aliases (normalised both sides), for credits that
* use the romanised name on one service and the Chinese name on the
* other. Exact-match only, so a wrong singer cannot slip through.
*/
const ARTIST_ALIASES = [
['周杰伦', 'jaychou'], ['林俊杰', 'jjlin'], ['邓紫棋', 'gem'],
['陈奕迅', 'easonchan'], ['蔡依林', 'jolintsai'], ['五月天', 'mayday'],
['蒋雪儿', 'snowj'], ['邓寓君', '等什么君'],
];
/**
* Normalised artist variants for the relaxed pass: bracket aliases,
* separator-split parts (A、B / A feat. B / A & B), Latin word order
* folded (Chou Jay = Jay Chou), honorific/band suffixes dropped and
* known aliases added.
*/
function artistVariants(name) {
const out = [];
const push = v => { if (v && out.indexOf(v) < 0) out.push(v);};
artistAliases(name).concat([stripBrackets(name)]).forEach(part => {
String(part).split(/[,，、\/／&＆+＋;；|｜×]|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bwith\b|\bvs\.?\b/i)
.forEach(piece => {
const p = piece.trim();
if (!p) return;
push(normalize(p));
const words = p.toLowerCase().match(/[a-z0-9]+/g);
if (words && words.length > 1) push(words.slice().sort().join(''));
});
});
out.slice().forEach(v => {
push(v.replace(/(乐队|组合|老师|同学|先生|小姐|酱|君|桑)$/, ''));
ARTIST_ALIASES.forEach(pair => {
if (v === pair[0]) push(pair[1]);
else if (v === pair[1]) push(pair[0]);
});
});
return out.filter(v => v.length >= 1);
}
/** True when a and b differ by at most one insertion/deletion/substitution. */
function editDistance1(a, b) {
if (Math.abs(a.length - b.length) > 1) return false;
let i = 0, j = 0, edits = 0;
while (i < a.length && j < b.length) {
if (a[i] === b[j]) { i++; j++; continue;}
if (++edits > 1) return false;
if (a.length > b.length) i++;
else if (b.length > a.length) j++;
else { i++; j++;}
}
return edits + (a.length - i) + (b.length - j) <= 1;
}
function artistFuzzy(s, a) {
return s === a || (Math.min(s.length, a.length) >= 2 && containsEither(s, a)) ||
(Math.min(s.length, a.length) >= 3 && editDistance1(s, a));
}
const INSTRUMENTAL = /伴奏|纯音乐|钢琴版|吉他版|instrumental|karaoke/i;

/**
* Search results that match the track on title AND artist, best first
* (exact title before contained title, then closest recording length).
* Candidates whose known length disagrees with the track by more than
* the tolerance are dropped: same title and singer, other recording.
* When the strict pass finds nothing, two relaxed passes run (see the
* file header); they never run alongside strict hits, so a cover by
* another singer cannot outrank or join the real recording.
*/
function matchSongs(songs, track) {
const title = normalize(plainTitle(track.title || ''));
const fullTitle = normalize(track.title || '');
const artistNames = Array.isArray(track.artists) && track.artists.length? track.artists: [track.artist];
const artists = artistNames
.reduce((all, a) => all.concat(artistAliases(a)), [])
.map(a => normalize(a)).filter(Boolean);
if (!title ||!artists.length) return [];
const durationMs = Number(track.durationMs) || 0;
const ranked = [];
(songs || []).forEach(song => {
if (!song) return;
const name = normalize(plainTitle(song.name));
const fullName = normalize(song.name);
let titleScore = 0;
if (name === title || fullName === fullTitle) titleScore = 2;
else if (Math.min(name.length, title.length) >= 2 && containsEither(name, title) &&
!INSTRUMENTAL.test(song.name)) titleScore = 1;
if (!titleScore) return;
const singerMatch = song.singers.some(singer =>
artistAliases(singer).map(normalize).some(s =>
artists.some(a => s === a || (Math.min(s.length, a.length) >= 2 && containsEither(s, a)))));
if (!singerMatch) return;
const diff = durationMs && song.intervalMs? Math.abs(song.intervalMs - durationMs): 0;
if (durationMs && song.intervalMs && diff > DURATION_TOLERANCE_MS) return;
ranked.push({ song, titleScore, diff});
});
if (ranked.length) {
ranked.sort((a, b) => (b.titleScore - a.titleScore) || (a.diff - b.diff));
return ranked.map(r => r.song);
}
/* Relaxed passes: exact bracket-stripped title is required, so only
* the artist credit (pass 1) or the length (pass 2) may be fuzzy. */
const core = titleCore(track.title || '');
if (!core) return [];
const trackVariants = artistNames.reduce((all, a) => all.concat(artistVariants(a)), []);
const relaxed = [];
(songs || []).forEach(song => {
if (!song || titleCore(song.name) !== core) return;
if (INSTRUMENTAL.test(song.name) && !INSTRUMENTAL.test(track.title || '')) return;
const singerVariants = (song.singers || [])
.reduce((all, s) => all.concat(artistVariants(s)), []);
const exactArtist = singerVariants.some(s => trackVariants.indexOf(s) >= 0);
const fuzzyArtist = exactArtist || singerVariants.some(s =>
trackVariants.some(a => artistFuzzy(s, a)));
if (!fuzzyArtist) return;
const diff = durationMs && song.intervalMs? Math.abs(song.intervalMs - durationMs): 0;
const known = durationMs && song.intervalMs;
if (known && diff > DURATION_TOLERANCE_MS && !(exactArtist && diff <= 2 * DURATION_TOLERANCE_MS))
return;
relaxed.push({ song, tier: known && diff > DURATION_TOLERANCE_MS? 2: 1, diff});
});
relaxed.sort((a, b) => (a.tier - b.tier) || (a.diff - b.diff));
return relaxed.map(r => r.song);
}

/* ---------- QRC decryption (non-standard 3DES, see header) ---------- */
const KEY1 = Buffer.from('!@#)(*$%', 'utf8');
const KEY2 = Buffer.from('123ZXC!@', 'utf8');
const KEY3 = Buffer.from('!@#)(NHL', 'utf8');
const S_BOXES = [
    [
        14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7,
        0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
        4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0,
        15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13,
    ],
    [
        15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10,
        3, 13, 4, 7, 15, 2, 8, 15, 12, 0, 1, 10, 6, 9, 11, 5,
        0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15,
        13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
    ],
    [
        10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8,
        13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
        13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7,
        1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12,
    ],
    [
        7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15,
        13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
        10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4,
        3, 15, 0, 6, 10, 10, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
    ],
    [
        2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9,
        14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
        4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14,
        11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
    ],
    [
        12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11,
        10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
        9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6,
        4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
    ],
    [
        4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1,
        13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
        1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2,
        6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
    ],
    [
        13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7,
        1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
        7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8,
        2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
    ],
];
const P_BOX = [
    16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10,
    2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25,
];
const E_BOX = [
    32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11,
    12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18, 19, 20, 21, 20, 21,
    22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];
const KEY_ROUND_SHIFT = [
    1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1,
];
const KEY_PERM_C = [
    56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1,
    58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35,
];
const KEY_PERM_D = [
    62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5,
    60, 52, 44, 36, 28, 20, 12, 4, 27, 19, 11, 3,
];
const KEY_COMPRESSION = [
    13, 16, 10, 23, 0, 4, 2, 27, 14, 5, 20, 9, 22, 18, 11, 3,
    25, 7, 15, 6, 26, 19, 12, 1, 40, 51, 30, 36, 46, 54, 29, 39,
    50, 44, 32, 47, 43, 48, 38, 55, 33, 52, 45, 41, 49, 35, 28, 31,
];
const IP_RULE = [
    34, 42, 50, 58, 2, 10, 18, 26, 36, 44, 52, 60, 4, 12, 20, 28,
    38, 46, 54, 62, 6, 14, 22, 30, 40, 48, 56, 64, 8, 16, 24, 32,
    33, 41, 49, 57, 1, 9, 17, 25, 35, 43, 51, 59, 3, 11, 19, 27,
    37, 45, 53, 61, 5, 13, 21, 29, 39, 47, 55, 63, 7, 15, 23, 31,
];
const INV_IP_RULE = [
    37, 5, 45, 13, 53, 21, 61, 29, 38, 6, 46, 14, 54, 22, 62, 30,
    39, 7, 47, 15, 55, 23, 63, 31, 40, 8, 48, 16, 56, 24, 64, 32,
    33, 1, 41, 9, 49, 17, 57, 25, 34, 2, 42, 10, 50, 18, 58, 26,
    35, 3, 43, 11, 51, 19, 59, 27, 36, 4, 44, 12, 52, 20, 60, 28,
];

function permuteFromKeyBytes(key, table) {
let output = 0;
for (let index = 0; index < table.length; index++) {
const pos = table[index];
const byteIndex = (pos >> 5) * 4 + 3 - ((pos & 31) >> 3);
const bit = (key[byteIndex] >> (7 - (pos & 7))) & 1;
if (bit) output = (output | (1 << (31 - index))) >>> 0;
}
return output >>> 0;
}
function rotateLeft28(value, amount) {
const val = value & 0xFFFFFFF0;
return (((val << amount) | (val >>> (28 - amount))) & 0xFFFFFFF0) >>> 0;
}
/** 16 round subkeys as [high24, low24] pairs; decrypt stores rounds reversed. */
function keySchedule(key, decrypt) {
const schedule = new Array(32);
let c = permuteFromKeyBytes(key, KEY_PERM_C);
let d = permuteFromKeyBytes(key, KEY_PERM_D);
for (let round = 0; round < 16; round++) {
c = rotateLeft28(c, KEY_ROUND_SHIFT[round]);
d = rotateLeft28(d, KEY_ROUND_SHIFT[round]);
let high24 = 0, low24 = 0;
for (let index = 0; index < 48; index++) {
const pos = KEY_COMPRESSION[index];
// QQ quirk: the D half is read at pos - 27, not pos - 28.
const bit = pos < 28? (c >>> (31 - pos)) & 1: (d >>> (31 - (pos - 27))) & 1;
if (!bit) continue;
if (index < 24) high24 |= 1 << (23 - index);
else low24 |= 1 << (47 - index);
}
const target = decrypt? 15 - round: round;
schedule[target * 2] = high24 >>> 0;
schedule[target * 2 + 1] = low24 >>> 0;
}
return schedule;
}
const DECRYPT_SCHEDULES = [keySchedule(KEY3, true), keySchedule(KEY2, false), keySchedule(KEY1, true)];

function applyPermutation64(hi, lo, rule, out) {
// Input as two 32-bit halves; rule holds 1-based source bit positions.
let outHi = 0, outLo = 0;
for (let index = 0; index < 64; index++) {
const source = rule[index] - 1;
const bit = source < 32? (hi >>> (31 - source)) & 1: (lo >>> (63 - source)) & 1;
if (!bit) continue;
if (index < 32) outHi = (outHi | (1 << (31 - index))) >>> 0;
else outLo = (outLo | (1 << (63 - index))) >>> 0;
}
out[0] = outHi >>> 0; out[1] = outLo >>> 0;
}
function makePermutationTables(rule) {
const left = new Array(2048), right = new Array(2048), tmp = [0, 0];
for (let bytePos = 0; bytePos < 8; bytePos++) {
for (let byteVal = 0; byteVal < 256; byteVal++) {
const hi = bytePos < 4? (byteVal << (24 - bytePos * 8)) >>> 0: 0;
const lo = bytePos < 4? 0: (byteVal << (56 - bytePos * 8)) >>> 0;
applyPermutation64(hi, lo, rule, tmp);
left[(bytePos << 8) | byteVal] = tmp[0];
right[(bytePos << 8) | byteVal] = tmp[1];
}
}
return { left, right};
}
function sBoxIndex(value) { return (value & 0x20) | ((value & 0x1F) >> 1) | ((value & 0x01) << 4);}
function applyPBox(input) {
let output = 0;
for (let index = 0; index < 32; index++)
if (input & (1 << (32 - P_BOX[index]))) output = (output | (1 << (31 - index))) >>> 0;
return output >>> 0;
}
function makeSpTable() {
const table = new Array(512);
for (let box = 0; box < 8; box++)
for (let input = 0; input < 64; input++)
table[(box << 6) | input] = applyPBox((S_BOXES[box][sBoxIndex(input)] << (28 - box * 4)) >>> 0);
return table;
}
function makeEBoxTables() {
const high = new Array(1024), low = new Array(1024);
for (let chunk = 0; chunk < 4; chunk++) {
for (let byteVal = 0; byteVal < 256; byteVal++) {
const input = (byteVal << ((3 - chunk) * 8)) >>> 0;
let high24 = 0, low24 = 0;
for (let index = 0; index < 24; index++)
if (input & (1 << (32 - E_BOX[index]))) high24 |= 1 << (23 - index);
for (let index = 24; index < 48; index++)
if (input & (1 << (32 - E_BOX[index]))) low24 |= 1 << (47 - index);
high[(chunk << 8) | byteVal] = high24 >>> 0;
low[(chunk << 8) | byteVal] = low24 >>> 0;
}
}
return { high, low};
}
const IP_TABLES = makePermutationTables(IP_RULE);
const INV_IP_TABLES = makePermutationTables(INV_IP_RULE);
const SP_TABLE = makeSpTable();
const E_BOX_TABLES = makeEBoxTables();

function fFunction(state, keyHigh24, keyLow24) {
const b0 = (state >>> 24) & 0xFF, b1 = (state >>> 16) & 0xFF;
const b2 = (state >>> 8) & 0xFF, b3 = state & 0xFF;
const xorHigh = ((E_BOX_TABLES.high[b0] | E_BOX_TABLES.high[256 | b1] |
E_BOX_TABLES.high[512 | b2] | E_BOX_TABLES.high[768 | b3]) ^ keyHigh24) >>> 0;
const xorLow = ((E_BOX_TABLES.low[b0] | E_BOX_TABLES.low[256 | b1] |
E_BOX_TABLES.low[512 | b2] | E_BOX_TABLES.low[768 | b3]) ^ keyLow24) >>> 0;
return (SP_TABLE[(xorHigh >>> 18) & 0x3F] | SP_TABLE[64 | ((xorHigh >>> 12) & 0x3F)] |
SP_TABLE[128 | ((xorHigh >>> 6) & 0x3F)] | SP_TABLE[192 | (xorHigh & 0x3F)] |
SP_TABLE[256 | ((xorLow >>> 18) & 0x3F)] | SP_TABLE[320 | ((xorLow >>> 12) & 0x3F)] |
SP_TABLE[384 | ((xorLow >>> 6) & 0x3F)] | SP_TABLE[448 | (xorLow & 0x3F)]) >>> 0;
}
function desCrypt(input, inputOffset, output, outputOffset, schedule) {
let left = 0, right = 0;
for (let i = 0; i < 8; i++) {
const tableIndex = (i << 8) | input[inputOffset + i];
left = (left | IP_TABLES.left[tableIndex]) >>> 0;
right = (right | IP_TABLES.right[tableIndex]) >>> 0;
}
for (let round = 0; round < 15; round++) {
const temp = right;
right = (left ^ fFunction(right, schedule[round * 2], schedule[round * 2 + 1])) >>> 0;
left = temp;
}
left = (left ^ fFunction(right, schedule[30], schedule[31])) >>> 0;
let outLeft = 0, outRight = 0;
for (let i = 0; i < 4; i++) {
const leftIndex = (i << 8) | ((left >>> (24 - i * 8)) & 0xFF);
outLeft = (outLeft | INV_IP_TABLES.left[leftIndex]) >>> 0;
outRight = (outRight | INV_IP_TABLES.right[leftIndex]) >>> 0;
const rightIndex = ((i + 4) << 8) | ((right >>> (24 - i * 8)) & 0xFF);
outLeft = (outLeft | INV_IP_TABLES.left[rightIndex]) >>> 0;
outRight = (outRight | INV_IP_TABLES.right[rightIndex]) >>> 0;
}
output[outputOffset] = (outLeft >>> 24) & 0xFF;
output[outputOffset + 1] = (outLeft >>> 16) & 0xFF;
output[outputOffset + 2] = (outLeft >>> 8) & 0xFF;
output[outputOffset + 3] = outLeft & 0xFF;
output[outputOffset + 4] = (outRight >>> 24) & 0xFF;
output[outputOffset + 5] = (outRight >>> 16) & 0xFF;
output[outputOffset + 6] = (outRight >>> 8) & 0xFF;
output[outputOffset + 7] = outRight & 0xFF;
}

/** Decrypts raw QRC cipher bytes -> inflated UTF-8 XML text, or null. */
function decryptQrcBytes(cipher) {
if (!cipher ||!cipher.length || cipher.length % 8!== 0) return null;
const decrypted = Buffer.alloc(cipher.length);
const temp1 = Buffer.alloc(8), temp2 = Buffer.alloc(8);
for (let offset = 0; offset < cipher.length; offset += 8) {
desCrypt(cipher, offset, temp1, 0, DECRYPT_SCHEDULES[0]);
desCrypt(temp1, 0, temp2, 0, DECRYPT_SCHEDULES[1]);
desCrypt(temp2, 0, decrypted, offset, DECRYPT_SCHEDULES[2]);
}
// QQ zero-pads the zlib stream to a block boundary; try dropping the pad.
let trailingZeros = 0;
while (trailingZeros < decrypted.length && decrypted[decrypted.length - 1 - trailingZeros] === 0)
trailingZeros++;
let firstText = null;
for (let drop = 0; drop <= Math.min(7, trailingZeros); drop++) {
let text;
try { text = zlib.inflateSync(decrypted.slice(0, decrypted.length - drop)).toString('utf8');}
catch (_) { continue;}
if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
if (!text.trim()) continue;
if (text.indexOf('LyricContent') >= 0 || text.indexOf('<QrcInfos') >= 0) return text;
if (firstText === null) firstText = text;
}
return firstText;
}
/** Decrypts a hex-encoded QRC cipher (musicu lyric field, crypt=1), or null. */
function decryptQrcHex(hex) {
const compact = String(hex || '').replace(/\s+/g, '');
if (!compact || compact.length % 2!== 0 ||!/^[0-9a-fA-F]+$/.test(compact)) return null;
return decryptQrcBytes(Buffer.from(compact, 'hex'));
}

function unescapeXmlEntities(text) {
return String(text)
.replace(/&#(x[0-9A-Fa-f]+|\d+);/g, (m, token) => {
const value = token[0] === 'x'? parseInt(token.slice(1), 16): parseInt(token, 10);
return value > 0 && value <= 0x10FFFF? String.fromCodePoint(value): m;
})
.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
.replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}
function looksLikeQrcText(text) {
return text.indexOf('LyricContent') >= 0 || text.indexOf('<QrcInfos') >= 0 ||
/\[\d+,\d+\][^\n]*\(\d+,\d+\)/.test(text);
}
/** QRC text out of decrypted XML (LyricContent attribute / CDATA / bare), or null. */
function extractQrcText(text) {
const patterns = [/<Lyric_1\b[^>]*\bLyricContent="([^"]*)"/, /\bLyricContent="([^"]*)"/];
for (let i = 0; i < patterns.length; i++) {
const m = patterns[i].exec(text);
if (m) {
const content = unescapeXmlEntities(m[1]).trim();
if (content) return content;
}
}
const cdata = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(text);
if (cdata && looksLikeQrcText(cdata[1].trim())) return cdata[1].trim();
const trimmed = String(text).trim();
return looksLikeQrcText(trimmed)? trimmed: null;
}
/** A musicu lyric payload (hex cipher, or defended plain/base64 shapes) -> QRC text or null. */
function decodeQrcPayload(lyric, crypt) {
const trimmed = String(lyric || '').trim();
if (!trimmed) return null;
if (looksLikeQrcText(trimmed)) return extractQrcText(trimmed);
if (crypt!== 0) {
const decrypted = decryptQrcHex(trimmed);
if (decrypted) return extractQrcText(decrypted);
}
// Hex despite crypt=0: try decrypt before base64, whose alphabet accepts hex too.
const compact = trimmed.replace(/\s+/g, '');
if (/^[0-9a-fA-F]+$/.test(compact) && compact.length % 16 === 0) {
const decrypted = decryptQrcHex(compact);
if (decrypted) return extractQrcText(decrypted);
}
if (/^[A-Za-z0-9+/=]+$/.test(compact)) {
const data = Buffer.from(compact, 'base64');
if (data.length) {
const text = data.toString('utf8');
if (looksLikeQrcText(text)) return extractQrcText(text);
try {
const inflated = zlib.inflateSync(data).toString('utf8');
if (looksLikeQrcText(inflated)) return extractQrcText(inflated);
} catch (_) { /* not zlib */}
const decrypted = decryptQrcBytes(data);
if (decrypted) return extractQrcText(decrypted);
}
}
return null;
}

/**
* QRC text -> [{ t, text, words: [{ t, d, text}]}] sorted by time.
* Lines are [lineStart,lineDuration]word(wordStart,wordDuration)... with
* absolute word ms. The line text is the words joined, degraded to the
* plain line shape the engine uses.
*/
function parseQrc(content) {
const out = [];
String(content || '').split(/\r?\n/).forEach(raw => {
const line = raw.trim();
const head = /^\[(\d+),(\d+)\]/.exec(line);
if (!head || out.length >= MAX_LINES) return;
const start = Number(head[1]);
const rest = line.slice(head[0].length);
const words = [];
const wordRe = /([^(]*)\((\d+),(\d+)\)/g;
let m;
while ((m = wordRe.exec(rest))) {
if (!m[1]) continue;
words.push({ t: Number(m[2]), d: Number(m[3]), text: m[1]});
}
const text = lrc.clean(words.length? words.map(w => w.text).join(''): rest);
if (!text) return;
out.push({ t: start, text, words});
});
out.sort((a, b) => a.t - b.t);
return out;
}

class QqLyrics {
constructor(dataDir, http, log, options) {
options = options || {};
this.http = http;
this.log = log || console;
this.now = options.now || Date.now;
this.sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
this.budgetMs = options.budgetMs || BUDGET_MS;
this.dir = path.join(dataDir, CACHE_DIR);
this.memory = new Map(); // key -> result
this.pending = new Map(); // key -> Promise
this.lastError = '';
}
_key(track) { return track.id && ID.test(track.id)? track.id: null;}
_file(key) { return path.join(this.dir, key + '.json');}
_read(key) {
if (!key) return null;
let v = null;
try { v = parseJson(fs.readFileSync(this._file(key), 'utf8'));} catch (_) { return null;}
if (!v || v.v!== 1 || typeof v.status!== 'string') return null;
if (v.status === 'synced') {
const lines = Array.isArray(v.lines)? v.lines.filter(l =>
l && typeof l.t === 'number' && typeof l.text === 'string'): [];
return lines.some(l => l.text)? { status: 'synced', lines, source: v.source || 'qq', cached: true}: null;
}
if (this.now() - (Number(v.at) || 0) > NEGATIVE_MS) return null;
return { status: v.status, lines: [], source: 'qq', cached: true};
}
_write(key, res) {
if (!key) return;
try {
if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, 0o700);
const tmp = this._file(key) + '.tmp';
fs.writeFileSync(tmp, JSON.stringify({ v: 1, at: this.now(), status: res.status,
source: res.source || 'qq', lines: res.lines || []}), { mode: 0o600});
fs.renameSync(tmp, this._file(key));
this._prune();
} catch (e) { this.log.warn('qq lyrics cache: ' + (e.code || e.message));}
}
_prune() {
let names;
try { names = fs.readdirSync(this.dir).filter(n => /\.json$/.test(n));} catch (_) { return;}
if (names.length <= CACHE_MAX) return;
names.map(n => {
let t = 0;
try { t = fs.statSync(path.join(this.dir, n)).mtimeMs || 0;} catch (_) {}
return { n, t};
}).sort((a, b) => a.t - b.t).slice(0, names.length - CACHE_MAX)
.forEach(e => { try { fs.unlinkSync(path.join(this.dir, e.n));} catch (_) {}});
}
clearCache() {
this.memory.clear();
let removed = 0;
try {
fs.readdirSync(this.dir).filter(n => /\.json$/.test(n))
.forEach(n => { try { fs.unlinkSync(path.join(this.dir, n)); removed++;} catch (_) {}});
} catch (_) {}
return removed;
}
_request(o, deadline) {
const remaining = deadline - this.now();
if (remaining <= 0) {
const e = new Error('QQ lyrics budget exceeded');
e.code = 'QQ_BUDGET';
return Promise.reject(e);
}
o.headers = Object.assign({}, HEADERS, o.headers || {});
o.timeoutMs = Math.max(1000, Math.min(9000, remaining));
return this.http.request(o);
}
_search(keyword, deadline) {
const pathname = '/soso/fcgi-bin/search_for_qq_cp?' + query({
format: 'json', inCharset: 'utf-8', outCharset: 'utf-8', notice: 0, platform: 'h5',
needNewCode: 1, zhidaqu: 1, catZhida: 1, t: 0, flag: 1, ie: 'utf-8', aggr: 0,
perpage: 10, n: 10, p: 1, remoteplace: 'txt.mqq.all', w: keyword,
});
return this._request({ method: 'GET', host: SEARCH_HOST, path: pathname}, deadline).then(res => {
if (res.status!== 200) {
const e = new Error('QQ search HTTP ' + res.status);
e.code = 'HTTP'; e.status = res.status;
throw e;
}
const json = parseJson(res.body);
const list = json && json.data && json.data.song && json.data.song.list;
return (Array.isArray(list)? list: []).map(songOf).filter(Boolean);
});
}
/** Word-timed QRC lines for a songmid, or [] when QQ has none usable. */
_qrcLines(songmid, deadline) {
const body = JSON.stringify({
comm: { ct: 24, cv: 4747474},
req_0: {
module: 'music.musichallSong.PlayLyricInfo',
method: 'GetPlayLyricInfo',
param: { crypt: 1, qrc: 1, type: 1, songMid: songmid},
},
});
return this._request({ method: 'POST', host: LYRIC_HOST, path: '/cgi-bin/musicu.fcg',
headers: { 'Content-Type': 'application/json'}, body}, deadline).then(res => {
if (res.status!== 200) {
const e = new Error('QQ QRC HTTP ' + res.status);
e.code = 'HTTP'; e.status = res.status;
throw e;
}
const json = parseJson(res.body);
const payload = json && json.req_0 && json.req_0.data;
if (!payload || typeof payload.lyric!== 'string' ||!payload.lyric.trim()) return [];
const text = decodeQrcPayload(payload.lyric, Number(payload.crypt));
return text? parseQrc(text): [];
});
}
/** Plain line LRC for a songmid (matched song without usable QRC), or []. */
_lrcLines(songmid, deadline) {
const body = query({ songmid, pcachetime: this.now(), g_tk: 5381, format: 'json'});
return this._request({ method: 'POST', host: SEARCH_HOST,
path: '/lyric/fcgi-bin/fcg_query_lyric_new.fcg',
headers: { 'Content-Type': 'application/x-www-form-urlencoded'}, body}, deadline).then(res => {
if (res.status!== 200) return [];
let text = String(res.body || '').trim();
if (text.indexOf('MusicJsonCallback(') === 0) {
text = text.slice('MusicJsonCallback('.length);
if (text[text.length - 1] === ')') text = text.slice(0, -1);
}
const json = parseJson(text);
if (!json || typeof json.lyric!== 'string' ||!json.lyric) return [];
const decoded = Buffer.from(json.lyric, 'base64').toString('utf8');
const lines = lrc.parse(decoded);
return lines.some(l => l.text)? lines: [];
});
}
_songLyrics(songs, index, deadline) {
if (index >= songs.length || index >= 3) return Promise.resolve(null);
const song = songs[index];
return this._qrcLines(song.songmid, deadline).then(lines => {
if (lines.some(l => l.text))
return { status: 'synced', lines, source: 'qq-qrc', songmid: song.songmid};
return this._lrcLines(song.songmid, deadline).then(lrcLines => {
if (lrcLines.some(l => l.text))
return { status: 'synced', lines: lrcLines, source: 'qq-lrc', songmid: song.songmid};
return this._songLyrics(songs, index + 1, deadline);
});
});
}
_fetch(track) {
const deadline = this.now() + this.budgetMs;
const title = plainTitle(track.title || '');
const keywords = [];
// Title + each artist alias first (邓寓君 / 等什么君 separately find the
// song where the bracketed full credit does not), plain title last.
artistAliases(track.artist).map(a => title + ' ' + a).concat([title]).forEach(k => {
k = k.trim();
if (k && keywords.indexOf(k) < 0) keywords.push(k);
});
const attempt = index => {
if (index >= keywords.length) return Promise.resolve({ status: 'none', lines: [], source: 'qq'});
return this._search(keywords[index], deadline).then(songs => {
// QQ search sometimes answers empty and recovers a moment later.
if (!songs.length && deadline - this.now() > 3000)
return this.sleep(800).then(() => this._search(keywords[index], deadline));
return songs;
}).then(songs => {
const matched = matchSongs(songs, track);
if (!matched.length) return attempt(index + 1);
return this._songLyrics(matched, 0, deadline).then(res =>
res || { status: 'none', lines: [], source: 'qq'});
});
};
return attempt(0).catch(error => {
// Out of budget: report "none" so the fallback source still gets its turn.
if (error && error.code === 'QQ_BUDGET') return { status: 'none', lines: [], source: 'qq'};
throw error;
});
}
/** -> Promise<{ status: 'synced' | 'none', lines, source}> (same shape as lrclib.js) */
get(track) {
const key = this._key(track) || (track.title + '\n' + track.artist + '\n' + track.durationMs);
if (this.memory.has(key)) return Promise.resolve(this.memory.get(key));
if (this.pending.has(key)) return this.pending.get(key);
const cached = this._read(this._key(track));
if (cached) { this.memory.set(key, cached); return Promise.resolve(cached);}
const job = this._fetch(track).then(res => {
this.pending.delete(key);
this.lastError = '';
this._write(this._key(track), res);
this.memory.set(key, res);
if (this.memory.size > 40) this.memory.delete(this.memory.keys().next().value);
return res;
}, error => {
this.pending.delete(key);
this.lastError = String(error && (error.message || error.code) || error);
throw error;
});
this.pending.set(key, job);
return job;
}
}

module.exports = { QqLyrics, normalize, matchSongs, artistAliases, songOf, parseQrc, decryptQrcHex,
extractQrcText, decodeQrcPayload, SEARCH_HOST, LYRIC_HOST, CACHE_MAX};
