'use strict';
// Every app's icon.png is the HMI's app tile: 140 x 140 px, as BMW's own (x_call's "..._140x140_Apps_..." images).
// The HMI draws it at its pixel size, so a larger one stands out in the installed-apps list (Video Hub 0.4.2: 256 px).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const apps = path.join(__dirname, '..', 'apps');
let n = 0;
fs.readdirSync(apps).forEach(id => {
    const file = path.join(apps, id, 'icon.png');
    if (!fs.existsSync(file)) return;
    const b = fs.readFileSync(file);
    assert.strictEqual(b.toString('latin1', 1, 4), 'PNG', id + ': icon.png is a PNG');
    assert.deepStrictEqual([b.readUInt32BE(16), b.readUInt32BE(20)], [140, 140], id + ': icon.png must be 140 x 140');
    n++;
});
assert.ok(n > 5);
console.log('ok: ' + n + ' app icons are 140 x 140');
