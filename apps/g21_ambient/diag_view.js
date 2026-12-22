'use strict';

const G = require('./kit/gauges');
const {bytes, describe, STATUS} = require('./safe_diag');
const {draw: drawQr} = require('./qr_log');

const VIEWS = [['overview', '总览'], ['bmw', 'BMW 颜色'], ['lin1', 'LIN 1'], ['lin2', 'LIN 2'],
    ['control', 'BDC 测试'], ['compare', '对比'], ['guided', '引导测试'], ['plan', '菜单 11 方案']];
const STATUS_ZH = { Waiting: '等待中', Running: '运行中', Success: '成功', 'Negative Response': '否定响应',
    Timeout: '超时', 'Transport Error': '传输错误', Cancelled: '已取消', 'Invalid Response': '响应无效',
    Changed: '已变化', Unchanged: '未变化', Added: '新增', Missing: '缺失', Replaced: '已替换',
    Invalid: '无效', Duplicate: '重复', 'Not checked': '未检查', Yes: '是', No: '否' };
const zh = value => STATUS_ZH[value] || value;
const LOG_BOUNDS = {x: 49, y: 174, w: 1491, h: 301};
const time = at => at ? new Date(at).toISOString().slice(11, 23) + ' UTC' : '未知';
const hex = (n, width) => n.toString(16).toUpperCase().padStart(width || 2, '0');
const tx = record => record && record.sent ? bytes(record.tx) : '未发送';

function text(cv, value, x, y, size, color, font) {
    cv.text(String(value), x, y, size, color, {font: font || 'label'});
}
function button(cv, t, control, x, y, w, label, action, key, active) {
    cv.roundRect(x, y, w, 42, 8, active ? '#256275' : '#253342');
    text(cv, label, x + 12, y + 27, 21, t.text);
    if (action) control(x, y, w, 42, key, action);
}
function detail(cv, t, value, x, y, maxWidth, color) {
    if (cv.textWidth(value, 20) > maxWidth) value = '完整信息见日志';
    text(cv, value, x, y, 20, color || t.text);
}
function outcome(rec) {
    if (!rec) return '未检查';
    if ([0x11, 0x12, 0x7E, 0x7F].includes(rec.nrc)) return '不支持 · ' + describe(rec);
    return describe(rec);
}
function timing(rec) { return rec ? rec.ms + ' ms · ' + time(rec.at) : '未检查'; }
function reachability(rec, diag) {
    if (!rec) return '未检查';
    if (!diag.fresh(rec)) return '未知 · 结果已过期';
    if (rec.rx) return '可达';
    return rec.status === STATUS.timeout ? '无响应' : '未知 · ' + zh(rec.status);
}

function overview(cv, t, m, control) {
    const d = m.diag, s = d.session, w = d.lastBdcWrite;
    const write = !w ? '未检查' : w.acknowledged ? 'ECU 已确认 · 实际效果未验证'
        : w.nrc === 0x31 ? '失败 · 请求超出范围' : outcome(w);
    const measured = d.comparison && d.fresh(d.comparison) && d.comparisonAttempt.status === STATUS.success ? d.comparison.rows : null;
    const rgbw = measured && measured.filter(row => row.color === true).length;
    const comparable = measured && measured.filter(row => typeof row.color === 'boolean').length;
    const bdcReply = d.bdc.map(b => reachability(b.read, d));
    const left = [
        'TASU · ' + (d.online ? '已连接' : d.connected === null && !d.lastError ? '等待中' : '不可用'),
        'RAM01（旧） · ' + reachability(d.ram, d),
        '身份 · ' + d.ramStatus + (d.ram && !d.fresh(d.ram) ? '（已过期）' : ''),
        'BDC · LIN 1 ' + bdcReply[0] + ' / LIN 2 ' + bdcReply[1],
        '车速 · ' + (d.speed === null ? '未知' : d.speed.toFixed(1) + ' km/h · ' + (d.speedAge / 1000).toFixed(1) + ' 秒前' + (d.speedFresh ? '' : '（已过期）')),
        '当前 BDC 测试 · ' + (d.busy ? '诊断运行中' : d.bdcWriteReady || '可手动确认'),
    ];
    const right = [
        'BDC LIN 颜色测试 · ' + write,
        'BDC 读取 · ' + d.bdc.map(b => !b.read ? '未检查' : !d.fresh(b.read) ? '已过期' :
            b.read.decoded ? '成功' : b.read.status === STATUS.success ? '布局未知' : zh(b.read.status)).join(' / '),
        '有效 LIN 记录 · ' + d.bdc.map(b => b.valid ? b.valid.data.valid +
            (!d.fresh(b.valid) || !b.read.decoded ? '（已过期）' : '') : '未知').join(' / '),
        'RGBW 变化 · ' + (!d.comparison ? '未检查' : !measured ? '已过期' : comparable ? rgbw + '/' + comparable + ' 已对比' : '未知 · 无匹配记录'),
        '目视结果（BMW 菜单） · ' + zh(d.wizard.physical),
        '最近传输错误 · ' + (d.lastError ? time(d.lastError.at) + ' · ' + d.lastError.text : '无记录'),
    ];
    left.forEach((row, i) => detail(cv, t, row, 52, 197 + i * 33, 730));
    right.forEach((row, i) => detail(cv, t, row, 825, 197 + i * 33, 710));
    detail(cv, t, s ? '#' + s.id + ' · ' + zh(s.status) + ' · ' + zh(s.stage) : '等待诊断请求', 52, 411, 1470, t.accent);
    button(cv, t, control, 52, 444, 250, '开始诊断', d.busy ? null : () => d.startDiagnostics(), 'diagnostics-start', true);
    if (d.busy) button(cv, t, control, 312, 444, 210, '取消', () => d.abort(), 'diagnostics-cancel');
}

function bmwColors(cv, t, m, control) {
    const bmw = m.bmw, last = bmw.last;
    const lines = [
        'BMW 原厂菜单颜色（ComfortFunctionIuK）- 不写 LIN',
        '接口 · ' + (bmw.available ? '已连接' : '不可用') +
            ' · 实时状态 ' + (bmw.statusFresh ? '最新' : '未收到 / 已过期'),
        '当前颜色选择 · ' + (bmw.slot === null ? '未知' : 'BMW 槽位 ' + bmw.slot),
        '氛围灯配置 · ' + (bmw.profile === null ? '未知 / 可选' : bmw.profile) +
            ' · 亮度 ' + (bmw.brightness === null ? '未知' : bmw.brightness),
        '最近操作 · ' + (last ? last.text : '未发送 BMW 原厂颜色命令'),
        '回读 · ' + (!last ? '未检查' : last.readback && last.acknowledged ?
            'BMW 菜单状态已匹配（LED 效果未单独确认）' :
            last.sent && last.acknowledged ? '设置已接受，状态尚未匹配' : '无已确认写入'),
    ];
    lines.forEach((line, i) => detail(cv, t, line, 52, 164 + i * 25, 1470,
        i === 4 && last && !last.acknowledged ? t.warn : t.text));
    for (let n = 1; n <= 12; n++) {
        const ix = (n - 1) % 6, iy = Math.floor((n - 1) / 6);
        const x = 52 + ix * 246, y = 320 + iy * 56;
        const selected = n === bmw.slot;
        button(cv, t, control, x, y, 220, selected ? 'BMW ' + n + '（当前）' : 'BMW 槽位 ' + n,
            bmw.ready && n !== bmw.slot ? () => bmw.setSlot(n) : null,
            'bmw-slot-' + n, selected);
    }
    detail(cv, t, bmw.message, 52, 432, 1480, bmw.ready ? t.accent : t.warn);
}

function ram(cv, t, m, control) {
    const d = m.diag, r = d.ram, w = d.lastWrite;
    const lines = [
        'ECU 0x37 · Service 22 · DID F150',
        'TX  ' + tx(r), 'RX  ' + (r && r.rx ? bytes(r.rx) : '无'),
        '结果 · ' + d.ramStatus, '响应 · ' + timing(r),
        '最近成功回复 · ' + time(d.lastSuccess[0x37]),
        '身份时效 · ' + (r ? d.fresh(r) ? '最新' : '已过期' : '未检查'),
        'NRC / 传输 · ' + outcome(r),
        '最近解码身份 · ' + (d.identity ? d.identity + ' · ' + time(d.identityAt) : '未知'),
    ];
    const p = w && w.parameters;
    const write = [
        'ECU 0x37 · Service 2E · DID E311',
        'TX  ' + tx(w), 'RX  ' + (w && w.rx ? bytes(w.rx) : '无'),
        '结果 · ' + (w ? w.text : '未检查'), '响应 · ' + timing(w),
        p ? 'NAD ' + p.nad + ' · 开关 ' + p.on + ' · RGB ' + p.rgb.join('/') + ' · 亮度 ' + p.brightness + ' · ' + p.seconds + ' 秒' : '参数 · 未检查',
        '确认 · ' + (w ? (w.acknowledged ? '是' : '否') : '未检查'),
        'RAM 命令实际效果 · 未验证',
    ];
    lines.forEach((row, i) => detail(cv, t, row, 52, 179 + i * 30, 720));
    write.forEach((row, i) => detail(cv, t, row, 825, 179 + i * 30, 710));
    button(cv, t, control, 52, 444, 245, '读取 RAM 身份', d.busy ? null : () => d.readRam(), 'read-ram');
    if (d.busy) button(cv, t, control, 310, 444, 180, '取消', () => d.abort(), 'ram-cancel');
}

function pageRows(cv, t, m, control, rows, x, y, size, width, rightX) {
    const page = Math.max(0, Math.min(m.page, Math.ceil(rows.length / size) - 1));
    rows.slice(page * size, page * size + size).forEach((row, i) =>
        detail(cv, t, row, x, y + i * 26, width, row.indexOf('Invalid') >= 0 ? t.warn : t.text));
    if (rows.length > size) {
        button(cv, t, control, rightX, 444, 120, '上一页', page > 0 ? () => m.setPage(page - 1) : null, 'page-prev');
        button(cv, t, control, rightX + 128, 444, 105, '下一页', (page + 1) * size < rows.length ? () => m.setPage(page + 1) : null, 'page-next');
        text(cv, (page + 1) + ' / ' + Math.ceil(rows.length / size), rightX + 249, 472, 21, t.dim);
    }
}

function lin(cv, t, m, control) {
    const d = m.diag, index = m.view === 'lin1' ? 0 : 1, bus = d.bdc[index], r = bus.read, good = bus.valid;
    const data = good && good.data;
    const meta = [
        'ECU 0x40 · Service 22 · DID ' + (index ? 'E3D1' : 'DA5F'),
        'TX  ' + tx(r), '结果 · ' + outcome(r), '响应 · ' + timing(r),
        '数据字节 · ' + (r && r.rx && r.nrc === null ? r.rx.length - 3 : '未知'),
        '最近解码 · ' + time(good && good.at),
        '布局 · ' + (!r ? '未检查' : r.decoded ? 'BDC_G05 格式匹配' : r.status === STATUS.success ? '未知 / 不完整' : '不可用'),
        '有效记录 · ' + (data ? data.valid + ' · 空槽位 ' + data.empty +
            (!d.fresh(good) || !r.decoded ? '（已过期）' : '') : '未知'),
        '寻址方式原始值 · ' + (data ? '0x' + hex(data.addressingRaw) : '未知'),
    ];
    meta.forEach((row, i) => detail(cv, t, row, 52, 170 + i * 29, 608));
    if (m.raw) {
        const rows = [];
        if (r && r.rx) {
            for (let i = 0; i < r.rx.length; i += 18)
                rows.push(hex(i, 4) + '   ' + bytes(r.rx.slice(i, i + 18)));
        }
        text(cv, 'RX · 完整 UDS 响应', 675, 167, 23, t.accent);
        if (!rows.length) text(cv, '未捕获到响应', 675, 210, 21, t.dim);
        pageRows(cv, t, m, control, rows, 675, 199, 9, 847, 1150);
    } else {
        const rows = data ? data.records.map(row => 'LIN ' + row.bus + '   NAD ' + String(row.nad).padStart(2, ' ') +
            '   ' + (row.valid ? row.rgbw.join(' / ') + '     ' + row.brightness + '     状态原始值 ' + bytes(row.raw.slice(6)) :
                '位置无效 · 原始值 ' + bytes(row.raw))) : [];
        text(cv, '总线 / NAD       R / G / B / W       亮度       状态字节', 675, 167, 21, t.accent);
        if (!rows.length) text(cv, data ? '无已填充记录' : '无解码记录', 675, 211, 21, t.dim);
        pageRows(cv, t, m, control, rows, 675, 199, 9, 847, 1150);
    }
    button(cv, t, control, 52, 444, 197, '读取 LIN ' + (index + 1), d.busy ? null : () => d.readBdc(index), 'read-bdc');
    if (d.busy) button(cv, t, control, 257, 444, 128, '取消', () => d.abort(), 'lin-cancel');
    button(cv, t, control, 675, 444, 220, m.raw ? 'LIN 记录' : '原始响应', m.toggleRaw, 'lin-raw');
}

function bdcControl(cv, t, m, control) {
    const d = m.diag, verified = d.bdcTargets, candidates = d.bdcCandidates;
    const targets = d.bdcTestTargets, sel = d.bdcSelection, last = d.lastBdcWrite;
    const target = targets.find(x => sel && x.bus === sel.bus && x.nad === sel.nad);
    const mode = target ? target.verified ? '已通过颜色对比验证' :
        '实验性 · 仅 LIN 记录 / 实际模块未验证' :
        d.experimentalLin ? '实验模式开' : '仅已验证（默认）';
    const lines = [
        'BDC_G05 · 2E DA5E (LIN1) / 2E E3D1 (LIN2)',
        '模式 · ' + mode,
        '引导测试 · 步骤 ' + d.wizard.step + '/4 · 实际变化：' + zh(d.wizard.physical),
        '目标 · ' + verified.length + ' 已验证 · ' + candidates.length +
            ' 实验性 · ' + targets.length + ' 可选',
        '已选 · ' + (sel ? 'LIN ' + sel.bus + ' NAD ' + sel.nad : '无'),
        '下一步 · ' + d.bdcGuidance,
        '写入状态 · ' + (d.bdcWriteReady || '就绪 · 确认两次'),
        '最近操作 · ' + (d.info || '无'),
        '最近结果 · ' + (last ? last.text + ' · 效果 ' + zh(last.physical) : '未发送写入'),
    ];
    lines.forEach((line, i) => detail(cv, t, line, 52, 169 + i * 28, 1460,
        i === 5 && !targets.length ? t.warn : t.text));
    button(cv, t, control, 52, 444, 203, '打开引导测试',
        d.busy ? null : () => m.select('guided'), 'bdc-open-guided');
    button(cv, t, control, 266, 444, 205, targets.length && !d.busy ? '下一个 LIN 目标' : '无 LIN 目标',
        d.busy || !targets.length ? null : () => d.nextBdcTarget(1), 'bdc-next-target');
    button(cv, t, control, 483, 444, 222,
        d.bdcConfirming ? '确认 BDC 测试' : target ? '测试已选 NAD' : '先选择目标',
        d.busy || !targets.length ? null :
            () => d.applyBdc(m.color, m.brightness, m.duration, () => true), 'bdc-test');
    if (last && last.acknowledged) {
        button(cv, t, control, 721, 444, 105, '亮了',
            () => d.markBdcPhysical('Yes'), 'bdc-lit');
        button(cv, t, control, 838, 444, 135, '没效果',
            () => d.markBdcPhysical('No'), 'bdc-unlit');
    }
    if (d.busy) button(cv, t, control, 991, 444, 140, '取消', () => d.abort(), 'bdc-cancel');
}

function comparison(cv, t, m, control) {
    const d = m.diag, result = m.guidedResult ? d.wizard.comparison : d.comparison;
    const reference = m.guidedResult ? d.wizard.reference : d.reference;
    const stale = result && (!d.fresh(result) || (!m.guidedResult && d.comparisonAttempt.status !== STATUS.success));
    text(cv, '基准 · ' + (reference ? time(reference.at) + (d.fresh(reference) ? '' : '（历史）') : '未捕获'), 52, 167, 22, t.text);
    const comparisonLabel = result ? time(result.at) + (stale ? '（已过期）' : '') : '未检查';
    const attempted = d.comparisonAttempt && !m.guidedResult ? ' · ' + zh(d.comparisonAttempt.status) : '';
    detail(cv, t, '对比 · ' + comparisonLabel + attempted, 825, 167, 710);
    if (!result) text(cv, '先捕获基准，在 BMW 菜单改颜色后再对比。', 52, 237, 25, t.dim);
    const records = result ? result.rows : [];
    if (result && !records.length) text(cv, '两次采样都没有已填充的 LIN 记录。', 52, 237, 24, t.dim);
    const colors = row => row ? 'RGBW ' + row.rgbw.join('/') + ' · B ' + row.brightness : '—';
    const rows = records.map(row => {
        const a = row.to || row.from;
        return 'LIN ' + a.bus + ' · NAD ' + a.nad + ' · ' + zh(row.status) + (row.color ? ' · 颜色' : '') +
            (row.brightness ? ' · 亮度' : '') + '     ' + colors(row.from) + '  →  ' + colors(row.to);
    });
    pageRows(cv, t, m, control, rows, 52, 209, 8, 1470, 1150);
    if (m.guidedResult) button(cv, t, control, 52, 444, 220, '返回引导测试', () => m.select('guided'), 'guided-back');
    else {
        button(cv, t, control, 52, 444, 220, '捕获基准', d.busy ? null : () => d.captureReference(), 'capture');
        button(cv, t, control, 283, 444, 150, '对比', d.busy || !d.reference ? null : () => d.compareReference(), 'compare');
        if (d.busy) button(cv, t, control, 445, 444, 155, '取消', () => d.abort(), 'compare-cancel');
    }
}

function guided(cv, t, m, control) {
    const d = m.diag, w = d.wizard;
    const labels = [
        '基准 · 捕获 BDC LIN 1 和 LIN 2（只读）',
        'BMW 菜单 · 手动改氛围灯颜色，等灯光稳定',
        '对照测量 · 把新 BDC 数据和基准对比',
        '目视检查 · 氛围灯明显变了吗？',
    ];
    labels.forEach((label, i) => text(cv, (i + 1) + '   ' + label, 52, 184 + i * 47, 25,
        i + 1 === w.step ? t.accent : t.text));
    const info = w.step === 4 ?
        '对比完成 · 观察到的 LED 变化：' + zh(w.physical) + ' · 已验证 NAD：' + d.bdcTargets.length :
        w.step === 2 ? '基准已捕获。改 BMW 原厂颜色，然后按下面的对比。' :
        w.step === 1 ? '正在捕获 LIN 1 和 LIN 2 基准；不会发送写入命令。' :
        '开始引导测试捕获基准。单独读 LIN 不够。';
    detail(cv, t, info, 52, 379, 1440);
    detail(cv, t, d.bdcGuidance, 52, 410, 1460,
        w.step === 4 && !d.bdcTargets.length ? t.warn : t.text);
    if (d.busy) button(cv, t, control, 52, 444, 200, '取消', () => d.abort(), 'guided-cancel');
    else {
        button(cv, t, control, 52, 444, 203, w.step ? '重新测试' : '开始引导测试', () => d.startDiagnostics(true), 'guided-start');
        if (w.step === 2 || w.step === 3)
            button(cv, t, control, 267, 444, 276, 'BMW 改色后对比', () => d.compareReference(true), 'guided-compare');
        if (w.step === 4) {
            ['Yes', 'No', 'Not checked'].forEach((answer, i) => button(cv, t, control, 280 + i * 162, 444, 150, zh(answer),
                () => d.markPhysical(answer), 'visual-' + i, w.physical === answer));
            button(cv, t, control, 790, 444, 220, '查看对比', () => m.select('compare', true), 'guided-results');
        }
    }
}

function offline(cv, t, m, control) {
    const plan = m.plan;
    text(cv, '菜单位置 11 · 离线预览', 52, 192, 28, t.accent);
    let summary = '为现有 iDrive 颜色位置 11 选择方案。';
    if (plan) summary = plan.codingReady === false
        ? '当前配置 ' + bytes(plan.oldProfile) + ' · 请求 RGB ' + plan.desiredRGB.join('/') + ' · 映射未验证'
        : '原厂配置 ' + bytes(plan.profile) + ' · 丁香紫 ' + plan.factoryLilacRGB.join('/');
    detail(cv, t, summary, 52, 249, 1400);
    button(cv, t, control, 52, 444, 256, '用当前颜色', m.currentPlan, 'current-plan');
    button(cv, t, control, 320, 444, 220, '原厂值', m.factoryPlan, 'factory-plan');
}

function drawDiagnostics(cv, t, m, control) {
    G.panel(cv, t, 24, 62, 1552, 445, '车辆诊断');
    VIEWS.forEach(([key, label], i) => button(cv, t, control, 52 + i * 189, 108, 182, label,
        () => m.select(key), 'diag-' + key, m.view === key));
    ({overview, bmw: bmwColors, lin1: lin, lin2: lin, control: bdcControl, compare: comparison, guided, plan: offline})[m.view](cv, t, m, control);
}

function drawLog(cv, t, m, control) {
    G.panel(cv, t, 24, 62, 1552, 445, m.export ? '二维码诊断导出' : '实时控制台 · 本次会话');
    if (m.export) {
        const report = m.export;
        cv.blit(G.layer('ambient-qr:' + report.id + ':' + report.page, 370, 370,
            layer => drawQr(layer, report.matrix, 0, 0, 370), cv.textScale), 55, 115);
        text(cv, '报告 ' + report.id + ' · ' + report.format.toUpperCase(), 462, 190, 25, t.accent);
        text(cv, 'QR ' + (report.page + 1) + ' / ' + report.pages.length, 462, 249, 38, t.text);
        text(cv, '逐页扫描。用 tools/ambient_qr_reassemble.py 重组。', 462, 294, 22, t.dim);
        text(cv, '离线导出 · 重组后 ' + report.size + ' 字节', 462, 328, 21, t.dim);
        button(cv, t, control, 462, 383, 150, '上一页', report.page > 0 ? () => m.qrPage(-1) : null, 'qr-prev');
        button(cv, t, control, 625, 383, 150, '下一页', report.page + 1 < report.pages.length ? () => m.qrPage(1) : null, 'qr-next');
        button(cv, t, control, 788, 383, 190, '返回日志', m.closeExport, 'qr-back');
        button(cv, t, control, 991, 383, 185, '导出文本', () => m.openExport('text'), 'qr-text');
        button(cv, t, control, 1188, 383, 190, '导出 JSON', () => m.openExport('json'), 'qr-json');
        return;
    }
    const page = m.log.page();
    text(cv, time(m.log.startedAt) + (m.log.dropped ? ' · ' + m.log.dropped + ' 条已淘汰' : ''), 55, 148, 20, t.dim);
    button(cv, t, control, 905, 121, 188, '更早', () => m.log.move(-12), 'BTN_LOG_UP');
    button(cv, t, control, 1103, 121, 188, '更新', () => m.log.move(12), 'BTN_LOG_DOWN');
    button(cv, t, control, 1300, 121, 232, '最新', () => m.log.latest(), 'BTN_LOG_LATEST');
    button(cv, t, control, 651, 121, 182, '导出日志', () => m.openExport('text'), 'log-export');
    button(cv, t, control, 490, 121, 150, '清除日志', m.clear, 'log-clear');
    cv.fillRect(49, 174, 1491, 301, '#101823');
    cv.scroll = {id: 'ambient-log', bounds: LOG_BOUNDS, bar: LOG_BOUNDS};
    page.lines.forEach((row, i) => cv.text(row.text, 61, 196 + i * 22, 18,
        row.level === 'error' ? t.crit : row.level === 'warning' ? t.warn : row.level === 'success' ? t.accent : t.text,
        {font: 'num', cellWidth: 12, literal: true}));
    const range = (page.total ? page.start + 1 : 0) + '–' + (page.start + page.lines.length) + ' / ' + page.total + ' 行';
    text(cv, m.error || '滑动或用更早 / 更新 · ' + range, 55, 494, 19, m.error ? t.warn : t.dim);
}

module.exports = {drawDiagnostics, drawLog};
