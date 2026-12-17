'use strict';

const {inflateSync} = require('zlib');

// The bundled console photos are non-interlaced, 8-bit RGBA PNGs.
function consolePixels(art) {
    const png = Buffer.from(art.png, 'base64');
    const {w, h} = art;
    if (png.length < 33 || png.readUInt32BE(0) !== 0x89504e47 || png.toString('ascii', 12, 16) !== 'IHDR' ||
        png.readUInt32BE(16) !== w || png.readUInt32BE(20) !== h || w < 1 || h < 1 || w > 320 || h > 320 ||
        png[24] !== 8 || png[25] !== 6 || png[26] || png[27] || png[28]) throw new Error('Invalid console picture format');
    const chunks = [];
    for (let at = 8; at + 12 <= png.length;) {
        const size = png.readUInt32BE(at), end = at + 8 + size, type = png.toString('ascii', at + 4, at + 8);
        if (end + 4 > png.length) throw new Error('Truncated console picture');
        if (type === 'IDAT') chunks.push(png.subarray(at + 8, end));
        if (type === 'IEND') break;
        at = end + 4;
    }
    const rows = inflateSync(Buffer.concat(chunks)), stride = w * 4;
    if (rows.length !== (stride + 1) * h) throw new Error('Invalid console picture size');
    const pixels = Buffer.allocUnsafe(stride * h);
    for (let row = 0, src = 0, dst = 0; row < h; row++) {
        const filter = rows[src++];
        if (filter > 4) throw new Error('Invalid console picture filter');
        for (let x = 0; x < stride; x++, src++, dst++) {
            const left = x >= 4 ? pixels[dst - 4] : 0;
            const above = row ? pixels[dst - stride] : 0;
            const corner = row && x >= 4 ? pixels[dst - stride - 4] : 0;
            let predictor = 0;
            if (filter === 1) predictor = left;
            if (filter === 2) predictor = above;
            if (filter === 3) predictor = (left + above) >> 1;
            if (filter === 4) {
                const a = Math.abs(above - corner), b = Math.abs(left - corner), c = Math.abs(left + above - 2 * corner);
                predictor = a <= b && a <= c ? left : b <= c ? above : corner;
            }
            pixels[dst] = rows[src] + predictor;
        }
    }
    return pixels;
}

module.exports = {consolePixels};
