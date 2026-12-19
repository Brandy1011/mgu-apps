'use strict';

// Everything Video Hub draws. Pure drawing from a view model: main.js decides,
// this file only paints (and registers the touch / controller targets it is
// handed). The kit's header carries the page tabs (G.frame), the colours come
// from the theme chosen in the app's settings.
//
// 0.3.0 look: gradient cards, a 16:9 "cover" per video (its colour follows the
// title, so the same video always looks the same), round transport controls,
// state chips and a checklist of small cards. Every touch target and its key
// is as in 0.2.0, so the controller walks the pages in the same order.
const qrcode = require('./qr_vendor');

const W = 1600, H = 520;
const TABS = ['Library', 'YouTube', 'Player', 'Connection'];
const PAGE = {LIBRARY:0, YOUTUBE:1, PLAYER:2, CONNECTION:3, LOGS:4};
const TOP = 58, FOOT_Y = 452, FOOT_H = 52, EDGE = 24;
const LIST_COLS = 2, LIST_ROWS = 4, PAGE_SIZE = LIST_COLS * LIST_ROWS;
// 16:9, as the decoder delivers it: the renderer fills the rectangle it is given.
const VIDEO = {x:EDGE, y:TOP, w:784, h:441};

const FOLD = {'ä':'ae', 'ö':'oe', 'ü':'ue', 'Ä':'Ae', 'Ö':'Oe', 'Ü':'Ue', 'ß':'ss',
    '‘':"'", '’':"'", '‚':"'", '‛':"'", '“':'"', '”':'"', '„':'"', '‟':'"', '–':'-', '—':'-', '…':'...'};
/** The baked fonts hold ASCII: fold umlauts and accents instead of printing '?'. */
function ascii(value) {
    let s = String(value === undefined || value === null ? '' : value).replace(/[ÄÖÜäöüß–-„…]/g, c => FOLD[c] || c);
    try { s = s.normalize('NFD').replace(/[̀-ͯ]/g, ''); } catch (_) {}
    return s.replace(/[^\x20-\x7e\u00b0\u00b1\u00b7\u00d7\u20ac]/g, '?').replace(/\s+/g, ' ').trim();
}
function clock(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0)), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
    const two = n => String(n).padStart(2, '0');
    return (h ? h + ':' + two(m) : String(m)) + ':' + two(s % 60);
}
function megabytes(bytes) {
    const mb = (Number(bytes) || 0) / 1048576;
    return mb >= 1000 ? (mb / 1024).toFixed(1) + ' GB' : mb >= 100 ? Math.round(mb) + ' MB' : mb.toFixed(1) + ' MB';
}

function makeUi(G, colors) {
    const withAlpha = colors.withAlpha, rgba = colors.rgba;
    const LIT = {literal:true};
    const BOLD = {font:'bold', spacing:1.5};
    // Covers: a dark two-colour ramp per video, picked by its title (8 fixed ramps, so the GPU keeps 8).
    const COVERS = [['#1f4d73', '#0b1726'], ['#5b2a63', '#170b1d'], ['#1f5a4a', '#0a1a15'], ['#6b4319', '#1d1208'],
        ['#30387d', '#0d1028'], ['#6d2433', '#1d0a0f'], ['#21566b', '#0a171d'], ['#4a4a56', '#141418']];
    const YT_COVER = ['#a3121f', '#30070b'];

    /** Readable text colour on a filled shape of colour c. */
    function inkOn(c) {
        const v = rgba(c);
        return (v[0] * 299 + v[1] * 587 + v[2] * 114) / 1000 > 150 ? '#05070a' : '#ffffff';
    }
    function hash(s) {
        let h = 2166136261;
        for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
        return h;
    }
    function fit(cv, value, size, width, opts) {
        const o = Object.assign({}, opts || {}, LIT);
        let s = ascii(value);
        if (cv.textWidth(s, size, o) <= width) return s;
        while (s.length > 1 && cv.textWidth(s + '...', size, o) > width) s = s.slice(0, -1);
        return s.trim() + '...';
    }
    /** Text cut to width; returns nothing. opts as cv.text. */
    function label(cv, value, x, y, size, color, width, opts) {
        const o = Object.assign({}, opts || {}, LIT);
        cv.text(width ? fit(cv, value, size, width, opts) : ascii(value), x, y, size, color, o);
    }
    /** Up to `lines` lines of wrapped text; returns the y after the last one. */
    function paragraph(cv, value, x, y, size, color, width, lines, opts) {
        const words = ascii(value).split(' '), o = Object.assign({}, opts || {}, LIT), out = [];
        let line = '';
        words.forEach(word => {
            const next = line ? line + ' ' + word : word;
            if (cv.textWidth(next, size, o) <= width || !line) line = next;
            else { out.push(line); line = word; }
        });
        if (line) out.push(line);
        out.slice(0, lines).forEach((s, i) => {
            const last = i === lines - 1 && out.length > lines;
            cv.text(last ? fit(cv, s + ' ...', size, width, opts) : fit(cv, s, size, width, opts), x, y + i * size * 1.3, size, color, o);
        });
        return y + Math.min(lines, out.length) * size * 1.3;
    }
    /** A raised card: the theme's panel gradient, a hairline edge. */
    function card(cv, t, x, y, w, h, r, glow) {
        cv.card(x, y, w, h, r, [[0, t.panelTop || '#16181c'], [1, t.panelBottom || '#0c0d10']]);
        cv.strokeRoundRect(x, y, w, h, r, 1, glow ? withAlpha(glow, 0.85) : withAlpha('#ffffff', 0.09));
    }
    /** A small rounded label: text in colour c on a faint fill of c. Returns its width. */
    function chip(cv, text, x, y, c, opts) {
        const o = opts || {}, size = o.size || 15, h = o.h || 28, txt = ascii(text).toUpperCase();
        const dot = o.dot ? 16 : 0, w = Math.ceil(cv.textWidth(txt, size, Object.assign({}, BOLD, LIT))) + 24 + dot;
        const x0 = o.right ? x - w : x;
        cv.roundRect(x0, y, w, h, h / 2, withAlpha(c, o.solid ? 0.95 : 0.16));
        if (dot) cv.circle(x0 + 15, y + h / 2, 4.5, o.solid ? inkOn(c) : c);
        cv.text(txt, x0 + 12 + dot, y + h / 2 + size * 0.36, size, o.solid ? inkOn(c) : c, Object.assign({}, BOLD, LIT));
        return w;
    }
    function stateColor(t, state) {
        return state === 'ok' ? t.ok || t.accent : state === 'off' ? t.dim : state === 'bad' ? t.crit : t.warn;
    }
    /**
     * A pill button (kit style). opts: { primary, color, off }. The touch target is the pill itself.
     */
    function button(cv, t, x, y, w, h, text, run, key, opts) {
        const o = opts || {}, S = o.color || t.sel || t.accent;
        if (o.primary && !o.off) {
            cv.roundRect(x, y, w, h, h / 2, withAlpha(S, 0.95));
        } else {
            cv.roundRect(x, y, w, h, h / 2, withAlpha(o.color || '#ffffff', o.off ? 0.025 : o.color ? 0.1 : 0.06));
            cv.strokeRoundRect(x, y, w, h, h / 2, 1.5, withAlpha(o.color || '#ffffff', o.off ? 0.1 : o.color ? 0.7 : 0.22));
        }
        cv.text(String(text).toUpperCase(), x + w / 2, y + h / 2 + h * 0.14, Math.min(21, h * 0.4),
            o.off ? withAlpha(t.dim, 0.55) : o.primary ? inkOn(S) : o.color || t.text, {align:'center', font:'bold', spacing:1.5});
        if (!o.off && run) cv.target(x, y, w, h, run, key, h / 2);
    }
    function playGlyph(cv, cx, cy, r, c) {
        cv.quad([[cx - r * 0.62, cy - r], [cx + r * 0.95, cy], [cx + r * 0.95, cy], [cx - r * 0.62, cy + r]], c);
    }
    function pauseGlyph(cv, cx, cy, r, c) {
        const bw = r * 0.42, gap = r * 0.36;
        cv.roundRect(cx - gap / 2 - bw, cy - r, bw, 2 * r, 2, c);
        cv.roundRect(cx + gap / 2, cy - r, bw, 2 * r, 2, c);
    }
    /** A round control: icon(cv, cx, cy, colour) draws its glyph. */
    function roundButton(cv, t, cx, cy, r, icon, run, key, opts) {
        const o = opts || {}, S = t.sel || t.accent;
        if (o.primary && !o.off) {
            cv.circle(cx, cy, r + 7, withAlpha(S, 0.14));
            cv.circle(cx, cy, r, withAlpha(S, 0.95));
        } else {
            cv.circle(cx, cy, r, withAlpha('#ffffff', o.off ? 0.025 : 0.07));
            cv.arc(cx, cy, r - 1.5, r, 0, 360, withAlpha('#ffffff', o.off ? 0.08 : 0.24));
        }
        icon(cv, cx, cy, o.off ? withAlpha(t.dim, 0.5) : o.primary ? inkOn(S) : t.text);
        if (!o.off && run) cv.target(cx - r, cy - r, 2 * r, 2 * r, run, key, r);
    }
    /** The 16:9 cover of a list entry: colour from the title, a play disc, the source in a corner. */
    function cover(cv, t, x, y, w, h, item, youtube, current) {
        const ramp = youtube ? YT_COVER : COVERS[hash(String(item.title || item.id)) % COVERS.length];
        cv.rampRect(x, y, w, h, 9, ramp);
        cv.card(x, y + h * 0.4, w, h * 0.6, 9, [[0, withAlpha('#000000', 0)], [1, withAlpha('#000000', 0.42)]]);
        const cx = x + w / 2, cy = y + h / 2 - 4;
        cv.circle(cx, cy, 17, withAlpha(current ? t.sel || t.accent : '#000000', current ? 0.95 : 0.38));
        if (current) pauseGlyph(cv, cx, cy, 7, inkOn(t.sel || t.accent));
        else playGlyph(cv, cx + 1, cy, 7.5, '#ffffff');
        const tag = youtube ? 'YT' : item.source === 'USB' ? 'USB' : 'FILE';
        cv.text(tag, x + 9, y + h - 8, 13, withAlpha('#ffffff', 0.92), {font:'bold', spacing:1.5});
    }
    function qr(cv, t, link, x, y, size, lockedText) {
        let code = null;
        if (link) try { code = qrcode(0, 'M'); code.addData(link); code.make(); } catch (_) { code = null; }
        if (!code) {
            cv.roundRect(x, y, size, size, 16, withAlpha('#000000', 0.4));
            cv.strokeRoundRect(x, y, size, size, 16, 1.5, withAlpha(t.warn, 0.45));
            cv.circle(x + size / 2, y + size / 2 - 52, 26, withAlpha(t.warn, 0.14));
            cv.text('!', x + size / 2, y + size / 2 - 42, 30, t.warn, {align:'center', font:'bold'});
            cv.text('QR LOCKED', x + size / 2, y + size / 2 + 6, 22, t.warn, {align:'center', font:'bold', spacing:1.5});
            paragraph(cv, lockedText || '', x + 24, y + size / 2 + 40, 17, t.dim, size - 48, 3);
            return;
        }
        const n = code.getModuleCount(), quiet = 3, cell = Math.floor(size / (n + quiet * 2)), span = cell * (n + quiet * 2);
        const ox = x + Math.floor((size - span) / 2), oy = y + Math.floor((size - span) / 2);
        cv.roundRect(x, y, size, size, 16, '#ffffff');
        for (let r = 0; r < n; r++) for (let c = 0; c < n; c++)
            if (code.isDark(r, c)) cv.fillRect(ox + (c + quiet) * cell, oy + (r + quiet) * cell, cell, cell, '#05070a');
    }

    /* ---------------- footer: a message or a hint on the left, buttons on the right ---------------- */
    function footer(cv, t, m, hint, buttons) {
        // Laid out from the right edge, drawn left to right: that is the order the controller's knob walks them.
        const shown = (buttons || []).filter(Boolean);
        const left = W - EDGE - shown.reduce((sum, b) => sum + b.w, 0) - 12 * Math.max(0, shown.length - 1);
        let x = left;
        shown.forEach(b => { button(cv, t, x, FOOT_Y, b.w, FOOT_H, b.text, b.run, b.key, b); x += b.w + 12; });
        const room = (shown.length ? left - 16 : W - EDGE) - EDGE;
        if (m.notice) {
            const c = m.notice.level === 'error' ? t.crit : m.notice.level === 'warn' ? t.warn : t.ok || t.accent;
            cv.roundRect(EDGE, FOOT_Y, room, FOOT_H, FOOT_H / 2, withAlpha(c, 0.14));
            cv.circle(EDGE + 26, FOOT_Y + FOOT_H / 2, 6, c);
            label(cv, m.notice.text, EDGE + 46, FOOT_Y + 33, 21, t.text, room - 64);
        } else if (hint) {
            cv.circle(EDGE + 8, FOOT_Y + FOOT_H / 2, 4, withAlpha(t.dim, 0.7));
            label(cv, hint, EDGE + 24, FOOT_Y + 33, 19, t.dim, room - 28);
        }
    }

    /* ---------------- Library / YouTube ---------------- */
    function drawEmpty(cv, t, youtube, a) {
        const h = FOOT_Y - TOP - 14, cx = W / 2;
        card(cv, t, EDGE, TOP + 2, W - 2 * EDGE, h - 2, 18);
        cv.circle(cx, TOP + 104, 50, withAlpha(t.sel || t.accent, 0.1));
        cv.circle(cx, TOP + 104, 34, withAlpha(t.sel || t.accent, 0.2));
        if (youtube) { cv.roundRect(cx - 22, TOP + 89, 44, 30, 8, t.text); playGlyph(cv, cx + 2, TOP + 104, 8, t.bg); }
        else playGlyph(cv, cx + 3, TOP + 104, 15, t.text);
        cv.text(youtube ? 'No YouTube links yet' : 'No videos yet', cx, TOP + 206, 34, t.text, {align:'center', font:'bold'});
        cv.text(youtube ? 'Scan the QR code on Connection and send a link from your phone.' :
            'Plug in a USB drive with MP4, MKV, MOV, WEBM or AVI files, or upload one from your phone.',
            cx, TOP + 248, 21, t.dim, {align:'center'});
        button(cv, t, cx - 170, TOP + 284, 340, 58, 'Open Connection', () => a.open(PAGE.CONNECTION), 'EMPTY_CONNECT', {primary:true});
    }
    function drawList(cv, t, m, a) {
        const youtube = m.page === PAGE.YOUTUBE, list = m.list, S = t.sel || t.accent;
        if (!list.total) drawEmpty(cv, t, youtube, a);
        const colW = (W - 2 * EDGE - 16) / LIST_COLS, rowH = 88, gap = 10;
        list.items.forEach((item, k) => {
            const col = k % LIST_COLS, row = Math.floor(k / LIST_COLS);
            const x = EDGE + col * (colW + 16), y = TOP + 2 + row * (rowH + gap), current = item.id === m.currentId;
            card(cv, t, x, y, colW, rowH, 14, current ? S : null);
            cover(cv, t, x + 9, y + 9, 124, rowH - 18, item, youtube, current);
            const tx = x + 150, right = current ? 150 : 70;
            label(cv, item.title, tx, y + 38, 24, t.text, colW - (tx - x) - right);
            label(cv, item.detail, tx, y + 68, 18, t.dim, colW - (tx - x) - right);
            if (current) chip(cv, 'Now playing', x + colW - 16, y + rowH / 2 - 14, S, {right:true, size:14});
            else {
                cv.circle(x + colW - 40, y + rowH / 2, 20, withAlpha('#ffffff', 0.06));
                playGlyph(cv, x + colW - 39, y + rowH / 2, 7.5, withAlpha(t.text, 0.85));
            }
            cv.target(x, y, colW, rowH, () => a.play(item), 'ITEM_' + (list.start + k), 14);
        });
        const paged = list.pages > 1;
        const count = list.total + (youtube ? list.total === 1 ? ' link' : ' links' : list.total === 1 ? ' video' : ' videos') +
            (paged ? '  ·  page ' + (list.page + 1) + ' of ' + list.pages : '');
        footer(cv, t, m, !m.allowed ? m.lockHint : list.total ? count + '  ·  select a video to play it' : '', [
            paged && {text:'Previous', w:190, key:'PREV', run:() => a.turn(-1), off:list.page === 0},
            paged && {text:'Next', w:150, key:'NEXT', run:() => a.turn(1), off:list.page >= list.pages - 1},
            !youtube && {text:'Rescan', w:170, key:'RESCAN', run:a.rescan},
        ]);
    }

    /* ---------------- Player ---------------- */
    function drawScreen(cv, t, p, a) {
        const v = VIDEO;
        cv.roundRect(v.x, v.y, v.w, v.h, 14, '#000000');
        if (p.picture) { a.video(cv, v.x, v.y, v.w, v.h, 14); return; }
        cv.card(v.x, v.y, v.w, v.h, 14, [[0, withAlpha(t.panelTop || '#16181c', 0.7)], [1, '#000000']]);
        cv.strokeRoundRect(v.x, v.y, v.w, v.h, 14, 1, withAlpha('#ffffff', 0.08));
        const cx = v.x + v.w / 2, cy = v.y + v.h / 2 - 30, c = p.error ? t.warn : t.dim;
        if (p.soundOnly) {
            // driving: no picture, the sound goes on (three bars, as a speaker's level)
            const S = t.sel || t.accent;
            cv.circle(cx, cy, 52, withAlpha(S, 0.12));
            [-18, 0, 18].forEach((dx, i) => { const h = [22, 40, 28][i]; cv.roundRect(cx + dx - 5, cy - h / 2, 10, h, 5, p.paused ? t.dim : S); });
            cv.text(p.paused ? 'SOUND PAUSED' : 'SOUND ONLY', cx, cy + 92, 24, t.text, {align:'center', font:'bold', spacing:1.5});
            cv.text(p.showPicture ? 'Parked: press Play to show the picture again.' : 'The picture is off while driving.',
                cx, cy + 126, 19, t.dim, {align:'center'});
            return;
        }
        cv.circle(cx, cy, 44, withAlpha(c, 0.1));
        if (p.busy) {
            cv.arc(cx, cy, 36, 42, 0, 360, withAlpha(t.text, 0.1));
            cv.arc(cx, cy, 36, 42, 0, 100, t.sel || t.accent);
        } else if (p.error) cv.text('!', cx, cy + 14, 40, t.warn, {align:'center', font:'bold'});
        else playGlyph(cv, cx + 4, cy, 16, withAlpha(t.text, 0.7));
        cv.text(ascii(p.status).toUpperCase(), cx, cy + 86, 24, c, {align:'center', font:'bold', spacing:1.5});
        if (p.busy) cv.text('This can take a few seconds.', cx, cy + 120, 19, t.dim, {align:'center'});
    }
    function drawPlayer(cv, t, m, a) {
        const p = m.player, v = VIDEO, S = t.sel || t.accent;
        drawScreen(cv, t, p, a);
        const x = v.x + v.w + 20, w = W - EDGE - x, ix = x + 28, iw = w - 56;
        card(cv, t, x, TOP, w, v.h, 18);
        // source and state
        const kind = p.kind === 'youtube' ? 'YouTube' : p.kind === 'USB' ? 'USB drive' : 'Library';
        chip(cv, kind, ix, TOP + 22, p.kind === 'youtube' ? '#ff4d5a' : t.accent2 || t.accent);
        const live = p.playing && !p.paused && !p.busy;
        chip(cv, p.status || 'Idle', ix + iw, TOP + 22, p.error ? t.warn : live ? t.ok || t.accent : t.dim, {right:true, dot:true});
        paragraph(cv, p.title || 'No video selected', ix, TOP + 88, 30, t.text, iw, 2, {font:'bold'});
        // where the picture is shown: CID, and cluster / HUD when mirrored
        if (p.screens && p.screens.length) {
            let sx = ix;
            p.screens.forEach(s => { sx += chip(cv, s.name, sx, TOP + 142, stateColor(t, s.state), {dot:true, size:13, h:24}) + 8; });
        }
        // time and progress
        const ty = TOP + 212;
        cv.text(clock(p.position), ix, ty, 42, t.text, {font:'num'});
        if (p.duration) cv.text(clock(p.duration), ix + iw, ty, 24, t.dim, {align:'right', font:'num'});
        const by = ty + 18, frac = p.duration ? Math.max(0, Math.min(1, p.position / p.duration)) : 0;
        cv.roundRect(ix, by, iw, 10, 5, withAlpha('#ffffff', 0.12));
        if (frac > 0) cv.rampRect(ix, by, Math.max(10, iw * frac), 10, 5, [withAlpha(S, 0.55), S], ix, iw);
        if (p.duration) { cv.circle(ix + iw * frac, by + 5, 12, withAlpha(S, 0.25)); cv.circle(ix + iw * frac, by + 5, 8, t.text); }
        // message line: a transient notice first, else the player's own error, else a warning (audio)
        const msg = m.notice ? m.notice.text : p.error || p.warning;
        if (msg) label(cv, msg, ix, by + 40, 19, m.notice && m.notice.level === 'info' ? t.dim : t.warn, iw);
        // transport: -15 s, play / pause, +15 s
        const cy = TOP + 322, mid = ix + iw / 2, idle = !p.playing;
        const seekText = s => (cv2, cx, cy2, c) => cv2.text(s, cx, cy2 + 8, 22, c, {align:'center', font:'bold'});
        roundButton(cv, t, mid - 132, cy, 38, seekText('-15'), () => a.seek(-15), 'SEEK_BACK', {off:idle || p.busy});
        roundButton(cv, t, mid, cy, 48, (cv2, cx, cy2, c) => {
            if (p.playing && !p.paused && !p.showPicture) pauseGlyph(cv2, cx, cy2, 16, c); else playGlyph(cv2, cx + 4, cy2, 17, c);
        }, a.toggle, 'PLAY_PAUSE', {primary:true, off:p.busy || !m.allowed && !p.soundOnly});
        roundButton(cv, t, mid + 132, cy, 38, seekText('+15'), () => a.seek(15), 'SEEK_FORWARD', {off:idle || p.busy || p.nearEnd});
        if (p.ended && !p.playing) cv.text('PLAY AGAIN', mid, cy + 72, 14, t.dim, {align:'center', font:'bold', spacing:2});
        cv.fillRect(ix, TOP + v.h - 72, iw, 1, withAlpha('#ffffff', 0.07));
        button(cv, t, ix, TOP + v.h - 58, 150, 42, 'Stop', a.stop, 'STOP', {color:t.crit});
        button(cv, t, ix + iw - 220, TOP + v.h - 58, 220, 42, 'Back to list', a.back, 'TO_LIST');
    }

    /* ---------------- Connection / Logs ---------------- */
    const STATE_WORD = {ok:'Ready', off:'Off', bad:'Fix', wait:'Wait'};
    function checks(cv, t, rows, x, y, w, h) {
        const rowH = Math.min(50, Math.floor(h / Math.max(1, rows.length))), size = rowH < 44 ? 18 : 20;
        rows.forEach((r, i) => {
            const ry = y + i * rowH, c = stateColor(t, r.state), ch = rowH - 6;
            cv.roundRect(x, ry, w, ch, 10, withAlpha('#ffffff', 0.035));
            cv.roundRect(x, ry + 8, 4, ch - 16, 2, c);
            const base = ry + ch / 2 + size * 0.36;
            label(cv, r.name, x + 20, base, size - 1, t.dim, 200);
            // a row with something to do: a solid chip (with an arrow), and the whole row answers a tap
            const word = (r.run && r.state === 'off' ? 'Turn on' : STATE_WORD[r.state] || r.state) + (r.run ? '  >' : '');
            const cw = chip(cv, word, x + w - 10, ry + (ch - 24) / 2, c, {right:true, size:13, h:24, solid:!!r.run});
            label(cv, r.value, x + 230, base, size, r.state === 'off' ? t.dim : t.text, w - 230 - cw - 24);
            if (r.run) cv.target(x, ry, w, ch, r.run, 'ROW_' + String(r.name).toUpperCase().replace(/[^A-Z0-9]+/g, '_'), 10);
        });
    }
    function qrPanel(cv, t, link, blocked, ready, caption, sub) {
        const panelH = FOOT_Y - TOP - 14, qrSize = 300;
        card(cv, t, EDGE, TOP, 372, panelH, 18);
        qr(cv, t, ready ? link : null, EDGE + 36, TOP + 22, qrSize, blocked);
        cv.text(caption, EDGE + 186, TOP + qrSize + 50, 17, ready ? t.text : t.dim, {align:'center', font:'bold', spacing:1.5});
        if (sub) label(cv, sub, EDGE + 186, TOP + qrSize + 72, 16, t.dim, 330, {align:'center'});
    }
    function drawConnection(cv, t, m, a) {
        const c = m.connection, panelH = FOOT_Y - TOP - 14;
        qrPanel(cv, t, c.link, c.blocked, c.ready, c.ready ? 'SCAN WITH YOUR PHONE' : 'PHONE IMPORT',
            c.ready ? 'Same Wi-Fi as the car' : '');
        const x = EDGE + 392, w = W - EDGE - x;
        card(cv, t, x, TOP, w, panelH, 18);
        checks(cv, t, c.rows, x + 16, TOP + 14, w - 32, panelH - 22);
        footer(cv, t, m, c.ready ? 'Upload videos or send YouTube links from the phone.' : c.blocked, [
            {text:'Check again', w:220, key:'RECHECK', run:a.recheck},
            {text:'Logs', w:150, key:'LOGS', run:() => a.open(PAGE.LOGS)},
        ]);
    }
    function drawLogs(cv, t, m, a) {
        const c = m.connection, d = m.logs, panelH = FOOT_Y - TOP - 14;
        qrPanel(cv, t, d.link, c.blocked, c.ready, c.ready ? 'SCAN TO DOWNLOAD THE LOG' : 'LOG DOWNLOAD', '');
        const x = EDGE + 392, w = W - EDGE - x;
        card(cv, t, x, TOP, w, panelH, 18);
        if (!d.events.length) cv.text('No events recorded yet.', x + 28, TOP + 60, 21, t.dim);
        d.events.forEach((e, i) => {
            const y = TOP + 18 + i * 35, c2 = e.level === 'ERROR' ? t.crit : e.level === 'WARN' ? t.warn : t.dim;
            if (i % 2 === 0) cv.roundRect(x + 14, y, w - 28, 33, 8, withAlpha('#ffffff', 0.03));
            cv.text(e.at.slice(11, 19), x + 28, y + 23, 17, t.dim, {font:'num'});
            chip(cv, e.level, x + 122, y + 5, c2, {size:12, h:22});
            label(cv, e.event + (e.detail ? '  ' + e.detail : ''), x + 214, y + 23, 18, e.level === 'INFO' ? t.text : c2, w - 240);
        });
        footer(cv, t, m, d.total + ' saved events from this and earlier sessions  ·  times in UTC', [
            {text:'Back', w:170, key:'LOGS_BACK', run:() => a.open(PAGE.CONNECTION)},
        ]);
    }

    /** Draw the page m.page. m: the view model (main.js viewModel), a: the actions. */
    function draw(cv, t, m, a) {
        cv.clear(t.bg);
        // a faint light from the top, so the page is not one flat black
        cv.gradientRect(0, 0, W, 200, [[0, withAlpha(t.sel || t.accent, 0.06)], [1, withAlpha(t.sel || t.accent, 0)]]);
        const badge = m.lock === 'parked' ? {text:'PARKED', color:t.ok || t.accent} :
            {text:m.lock === 'moving' ? 'MOVING' : 'NO SPEED SIGNAL', color:m.allowed ? t.accent : t.crit};
        G.frame(cv, t, TABS, Math.min(m.page, PAGE.CONNECTION), [badge]);
        if (m.page === PAGE.PLAYER) drawPlayer(cv, t, m, a);
        else if (m.page === PAGE.CONNECTION) drawConnection(cv, t, m, a);
        else if (m.page === PAGE.LOGS) drawLogs(cv, t, m, a);
        else drawList(cv, t, m, a);
        return cv;
    }
    return {draw, fit, inkOn};
}

module.exports = { makeUi, ascii, clock, megabytes, TABS, PAGE, PAGE_SIZE, VIDEO, W, H };
