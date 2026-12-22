'use strict';

const G = require('./kit/gauges');
const A = require('./logic');
const {drawDiagnostics, drawLog} = require('./diag_view');

const TABS = ['颜色', '收藏', '驾驶模式', '诊断', '日志'];
const COLOR = 0, FAVORITES = 1, DRIVE_MODES = 2, DIAGNOSTICS = 3, LOG = 4;
const PICKER = { x: 56, y: 168, w: 632, h: 124 };
const TRACK = { x: 155, w: 445 };
const SLIDERS = [
    { key: 'customRed', title: '红', y: 312, max: 254, tint: '#EE5866' },
    { key: 'customGreen', title: '绿', y: 355, max: 254, tint: '#49D59E' },
    { key: 'customBlue', title: '蓝', y: 398, max: 254, tint: '#5C91FF' },
    { key: 'brightness', title: '亮度', y: 452, max: 100, unit: '%', tint: '#F1C65B' },
];
const PRESET_LABELS = ['暖白', '蓝色', '红色', '绿色', '紫色', '关闭'];
const MODE_LABELS = { sport: '运动', comfort: '舒适', eco: '节能', adaptive: '自适应' };
const text = (cv, s, x, y, size, color, options) => cv.text(String(s), x, y, size, color, options || {});
const rgbHex = rgb => rgb.map(n => n.toString(16).padStart(2, '0')).join('').toUpperCase();
const swatches = A.SATURATIONS.slice().reverse().map(saturation =>
    A.HUES.map(hue => '#' + rgbHex(A.hsvToRgb(hue, saturation))));

function button(cv, t, x, y, w, h, label, active, tint) {
    cv.roundRect(x, y, w, h, 8, active ? '#256275' : '#253342');
    if (tint) cv.roundRect(x + 8, y + (h - 12) / 2, 12, 12, 3, tint);
    text(cv, label, x + (tint ? 26 : 14), y + h / 2 + 7, 22, active ? '#FFFFFF' : t.text);
}

function status(cv, message, x, y, width, color) {
    let remaining = String(message);
    for (let line = 0; line < 2 && remaining; line++) {
        let end = remaining.length;
        const suffix = line === 1 && cv.textWidth(remaining, 22) > width ? '…' : '';
        while (end > 0 && cv.textWidth(remaining.slice(0, end) + suffix, 22) > width) end--;
        if (line === 0 && end < remaining.length) {
            const space = remaining.lastIndexOf(' ', end);
            if (space > 0) end = space;
        }
        text(cv, remaining.slice(0, end) + suffix, x, y + line * 27, 22, color);
        remaining = remaining.slice(end).trim();
    }
}

function drawPicker(cv, grid, on) {
    const p = PICKER;
    swatches.forEach((row, iy) => row.forEach((value, ix) => {
        const x = Math.ceil(ix * p.w / row.length), right = Math.ceil((ix + 1) * p.w / row.length);
        const y = Math.ceil(iy * p.h / swatches.length), bottom = Math.ceil((iy + 1) * p.h / swatches.length);
        cv.fillRect(p.x + x, p.y + y, right - x, bottom - y, value);
        if (on && A.HUES[ix] === grid.hue && 100 - A.SATURATIONS[iy] === grid.saturation) {
            cv.strokeRoundRect(p.x + x + 1, p.y + y + 1, right - x - 2, bottom - y - 2, 3, 2, '#FFFFFF');
        }
    }));
}

function drawColor(cv, t, m, control) {
    const { color, brightness, preset, grid, duration, notice, confirming, online, busy, configured, ready } = m;
    G.panel(cv, t, 24, 62, 701, 445, '颜色和亮度');
    PRESET_LABELS.forEach((label, i) => {
        const x = 56 + i * 105;
        button(cv, t, x, 111, 99, 41, label, preset === i, A.COLORS[i].on ? '#' + rgbHex(A.COLORS[i].rgb) : '#101820');
        control(x, 111, 99, 41, 'preset-' + i, () => m.choosePreset(i));
    });
    drawPicker(cv, grid, color.on);
    SLIDERS.forEach((spec, i) => {
        const value = i === SLIDERS.length - 1 ? brightness : color.rgb[i];
        const extent = Math.round(TRACK.w * value / spec.max), y = spec.y;
        text(cv, spec.title, 56, y + 12, 22, t.text);
        cv.roundRect(TRACK.x, y, TRACK.w, 14, 6, '#253342');
        if (extent) cv.roundRect(TRACK.x, y, extent, 14, 6, spec.tint);
        cv.strokeRoundRect(TRACK.x + extent - 5, y - 4, 10, 22, 4, 2, '#FFFFFF');
        button(cv, t, 621, y - 11, 70, 38, value + (spec.unit || ''), false);
        control(621, y - 11, 70, 38, spec.key, () => m.editSlider(i));
    });

    G.panel(cv, t, 746, 62, 830, 445, '预览');
    const shaded = color.rgb.map(n => Math.round(n * brightness / 100));
    cv.roundRect(778, 113, 760, 134, 12, '#' + rgbHex(shaded));
    text(cv, color.name, 778, 294, 35, t.text, { font: 'bold' });
    text(cv, '#' + rgbHex(color.rgb), 1538, 294, 32, t.text, { align: 'right', font: 'num' });
    text(cv, 'BDC LIN 测试 · ' + duration + ' 秒', 778, 340, 23, t.dim);
    button(cv, t, 778, 369, 368, 52, confirming ? '确认 BDC 测试' : !configured || !ready ? '设置 RGB 测试' : '测试 RGB（BDC）', online && !busy);
    control(778, 369, 368, 52, 'apply', m.apply);
    button(cv, t, 1160, 369, 365, 52, 'BMW 原厂颜色', true);
    control(1160, 369, 365, 52, 'bmw-colors', m.openBmwSlots);
    status(cv, notice, 778, 456, 753, online ? t.text : t.dim);
}

function lookText(look) {
    if (!look) return '空';
    const { rgb, brightness, on } = look.main;
    return (on ? '#' + rgbHex(rgb) : '关闭') + '   ·   ' + brightness + '%';
}

function drawFavorites(cv, t, m, control) {
    G.panel(cv, t, 24, 62, 1552, 445, '已保存的搭配');
    for (let i = 0; i < 6; i++) {
        const x = 44 + (i % 3) * 505, y = 109 + Math.floor(i / 3) * 122;
        const look = m.favorites[i];
        cv.roundRect(x, y, 477, 108, 12, i === m.selected ? '#204B5B' : '#222E3C');
        text(cv, '收藏 ' + (i + 1), x + 20, y + 37, 26, t.text, { font: 'bold' });
        if (look) cv.roundRect(x + 20, y + 52, 64, 37, 6, '#' + rgbHex(look.main.rgb));
        text(cv, lookText(look), x + (look ? 106 : 20), y + 79, 23, look ? t.text : t.dim);
        control(x, y, 477, 108, 'favorite-' + i, () => m.select(i));
    }
    button(cv, t, 44, 375, 246, 48, '保存当前搭配', true);
    control(44, 375, 246, 48, 'save-fav', m.save);
    if (m.favorites[m.selected]) {
        button(cv, t, 302, 375, 235, 48, '载入编辑', false);
        control(302, 375, 235, 48, 'load-fav', m.load);
        button(cv, t, 549, 375, 176, 48, '删除', false);
        control(549, 375, 176, 48, 'delete-fav', m.remove);
    }
    text(cv, m.notice, 47, 471, 21, t.dim);
}

function drawModes(cv, t, m, control) {
    G.panel(cv, t, 24, 62, 720, 445, '驾驶模式');
    G.panel(cv, t, 765, 62, 811, 445, MODE_LABELS[m.modes[m.selected].name] + '模式搭配');
    m.modes.forEach(({ name, look }, i) => {
        const y = 115 + i * 72;
        button(cv, t, 54, y, 660, 53, MODE_LABELS[name] || name, i === m.selected);
        text(cv, lookText(look), 691, y + 34, 22, t.text, { align: 'right' });
        control(54, y, 660, 53, 'mode-' + name, () => m.select(i));
    });
    text(cv, '车辆模式 · ' + (MODE_LABELS[m.driveMode] || '不可用'), 54, 472, 22, t.dim);
    button(cv, t, 797, 129, 337, 50, '保存当前搭配', true);
    control(797, 129, 337, 50, 'save-mode', m.save);
    if (m.modes[m.selected].look) {
        button(cv, t, 1150, 129, 365, 50, '载入编辑', false);
        control(1150, 129, 365, 50, 'load-mode', m.load);
        button(cv, t, 797, 194, 337, 50, '删除搭配', false);
        control(797, 194, 337, 50, 'delete-mode', m.remove);
    }
    button(cv, t, 797, 281, 400, 50, '跟随车辆模式 · ' + (m.following ? '开' : '关'), m.following);
    control(797, 281, 400, 50, 'follow-mode', m.follow);
    text(cv, m.notice, 797, 391, 22, t.text);
    text(cv, '在编辑器中跟随车辆模式。', 797, 472, 21, t.dim);
}

function valueEditor(spec, value, commit) {
    let draft = value;
    return {
        title: spec.title,
        move(delta) { draft = Math.max(0, Math.min(spec.max, draft + delta)); },
        press() { commit(draft); return 'close'; },
        back() { return 'close'; },
        draw(cv, t, fallback = false) {
            cv.clear(t.bg);
            G.panel(cv, t, 352, 100, 896, 380, spec.title);
            text(cv, draft + (spec.unit || ''), 800, 235, 76, t.text, { align: 'center', font: 'num' });
            const bar = Math.round(700 * draft / spec.max);
            cv.roundRect(450, 269, 700, 12, 5, '#253342');
            if (bar > 0) cv.roundRect(450, 269, bar, 12, 5, spec.tint);
            if (fallback) {
                text(cv, '上一个 / 下一个调整 · 选择保存', 800, 367, 24, t.text, { align: 'center' });
                text(cv, '下一页取消', 800, 412, 21, t.dim, { align: 'center' });
                return [];
            }
            const targets = [
                { x: 451, w: 150, label: '−1', act: () => this.move(-1) },
                { x: 616, w: 150, label: '+1', act: () => this.move(1) },
                { x: 786, w: 170, label: '取消', act: () => this.back() },
                { x: 970, w: 180, label: '确定', act: () => this.press() },
            ];
            targets.forEach(target => {
                target.y = 322; target.h = 52;
                button(cv, t, target.x, target.y, target.w, target.h, target.label, target.label === '确定');
            });
            text(cv, '转动旋钮调整 · 按下保存', 800, 430, 21, t.dim, { align: 'center' });
            return targets;
        },
    };
}

function drawPage(cv, t, tab, model, control) {
    G.frame(cv, t, TABS, tab, []);
    [drawColor, drawFavorites, drawModes, drawDiagnostics, drawLog][tab](cv, t, model, control);
}

module.exports = { TABS, COLOR, FAVORITES, DRIVE_MODES, DIAGNOSTICS, LOG, PICKER, TRACK, SLIDERS, drawPage, valueEditor };
