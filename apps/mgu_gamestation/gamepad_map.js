'use strict';

/**
 * A controller paired with the phone (Xbox, PlayStation, Switch Pro, ...) in the browser's
 * "standard" Gamepad layout -> GameStation keys. Face buttons go by position, as in RetroArch:
 * bottom/right are B/A on Nintendo systems, Cross/Circle on PlayStation, B/C on Mega Drive.
 * Plain ES5: the same function runs in the phone page (inlined) and in the tests.
 */
function padKeys(kind, buttons, axes) {
    var out = {}, i;
    var on = function (n) { var b = buttons[n]; return !!b && (b.pressed || b.value > 0.5); };
    var ax = function (n) { return axes[n] || 0; };
    // N64 as in RetroArch: bottom = A, left = B, right/top = C down/C up.
    // Neo Geo A-D and the Atari fire button as RetroArch lays them out (bottom = A / fire).
    var face = kind === 'ps1' ? ['a', 'b', 'y', 'x'] : kind === 'genesis' || kind === 'megacd' ? ['b', 'c', 'a', 'x'] :
        kind === 'n64' ? ['a', 'rDown', 'b', 'rUp'] : kind === 'neogeo' || kind === 'neocd' ? ['a', 'b', 'c', 'x'] :
        kind === 'a5200' || kind === 'a800' ? ['a', 'b', 'y', 'x'] : kind === 'pokemini' ? ['b', 'a', 'c', 'x'] : ['b', 'a', 'y', 'x'];
    for (i = 0; i < 4; i++) if (on(i)) out[face[i]] = true;
    var rest = {4: 'l', 5: 'r', 6: 'l2', 7: 'r2', 8: 'select', 9: 'start', 12: 'up', 13: 'down', 14: 'left', 15: 'right'};
    for (i in rest) if (on(+i)) out[rest[i]] = true;
    if (ax(1) < -0.5) out.up = true;
    if (ax(1) > 0.5) out.down = true;
    if (ax(0) < -0.5) out.left = true;
    if (ax(0) > 0.5) out.right = true;
    // The right stick is the second D-pad (Virtual Boy, WonderSwan).
    if (ax(3) < -0.5) out.rUp = true;
    if (ax(3) > 0.5) out.rDown = true;
    if (ax(2) < -0.5) out.rLeft = true;
    if (ax(2) > 0.5) out.rRight = true;
    return out;
}

/** The left analog stick as [x, y] rounded to 1/100 (sent for consoles with an analog stick). */
function padAxes(axes) {
    var r = function (v) { v = +v || 0; return Math.max(-1, Math.min(1, Math.round(v * 100) / 100)); };
    return [r(axes[0]), r(axes[1])];
}

module.exports = {padKeys, padAxes};
