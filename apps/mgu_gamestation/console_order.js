'use strict';
// The order of the console cards on the Games overview, freely arranged on the car (Arrange).
// Kept in the app's data folder as console-order.json: ["snes", "gba", ...]. Without one, consoles
// with games come first, then the registry order (as before 0.15.0).
const fs = require('fs');
const path = require('path');

const FILE = 'console-order.json';

function load(dir, known) {
    try {
        const v = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'));
        if (!Array.isArray(v)) return null;
        const ids = v.filter((id, i) => typeof id === 'string' && known.indexOf(id) >= 0 && v.indexOf(id) === i);
        return ids.length ? ids : null;
    } catch (_) { return null; }
}

function save(dir, ids) {
    const file = path.join(dir, FILE);
    if (!ids) { try { fs.unlinkSync(file); } catch (_) { /* none */ } return; }
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(ids));
    fs.renameSync(tmp, file);
}

/** consoles: [{id, index, count}]; order: ids or null. Consoles missing from the order go last. */
function sort(consoles, order) {
    const out = consoles.slice();
    if (!order) return out.sort((x, y) => (y.count ? 1 : 0) - (x.count ? 1 : 0) || x.index - y.index);
    const at = id => { const i = order.indexOf(id); return i < 0 ? order.length : i; };
    return out.sort((x, y) => at(x.id) - at(y.id) || x.index - y.index);
}

/** The full order after moving id by d places (d = -1 earlier, +1 later). shown: the ids as shown now. */
function move(shown, id, d) {
    const ids = shown.slice(), i = ids.indexOf(id), j = i + d;
    if (i < 0 || j < 0 || j >= ids.length) return ids;
    ids.splice(i, 1);
    ids.splice(j, 0, id);
    return ids;
}

module.exports = {FILE, load, save, sort, move};
