'use strict';
/* CarNowPlaying: playback state from the head unit's own media signals
 * (CarPlay / Bluetooth / USB), shaped like spotify.js so the engine does
 * not care where the track came from. Read-only signal subscription via
 * nowplaying.js (route proven by aref_carlyrics). No Spotify account,
 * no Premium, no token import: whatever CarPlay plays is what shows. */
const fs = require('fs');
const { NowPlaying } = require('./nowplaying.js');
const SHARED = '/tmp/mgu-nowplaying.json';

const IFACES = [
    { iface: 'de.bmw.infotainment.a4a.carplay.CarPlayManager', instances: ['CarPlayManagerInst1'] },
    { iface: 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer',
        instances: ['CarPlayMedia', 'ExternalDeviceBtA', 'ExternalDeviceBtB'], only: true,
        fields: ['currentItemMetadata', 'currentItemTime', 'currentItemId', 'playerState', 'playbackSpeed'] },
    { iface: 'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState', instances: ['HMI_CID'], only: true,
        fields: ['mainMenuMetadata', 'playerMetadata', 'trackProgress'] },
];

class CarNowPlaying {
    constructor(signals, log, onChange) {
        this.log = log || console;
        this.state = 'ready';
        this.lastError = null;
        this.np = new NowPlaying(signals, this.log, IFACES);
        if (onChange && this.np.onChange) this.np.onChange(onChange);
        this.started = this.np.start().catch((e) => {
            this.lastError = e && e.message;
            this.log.warn('car nowplaying start: ' + this.lastError);
        });
    }
    signedIn() { return true; }
    signOut() { return { ok: true, message: '车机播放源：无需退出登录。' }; }
    importFromUsb() { return { ok: false, message: '不用导入：歌曲信息来自车机。' }; }
    nowPlaying() {
        // Car Spotify lossless player shares its exact track/progress here;
        // it wins over media signals (OapGenericMedia has no metadata there).
        try {
            const sh = JSON.parse(fs.readFileSync(SHARED, 'utf8'));
            if (sh && sh.title && Date.now() - (sh.at || 0) < 5000) {
                return Promise.resolve({
                    kind: 'track', id: 'shared:' + (sh.id || sh.title + '|' + sh.artist),
                    title: sh.title, artist: sh.artist || '',
                    artists: sh.artist ? [sh.artist] : [], album: sh.album || '',
                    durationMs: sh.durationMs || 0, progressMs: sh.progressMs || 0,
                    playing: !!sh.playing, at: sh.at,
                });
            }
        } catch (_) {}
        const t = this.np.track();
        if (!t || !t.title) return Promise.resolve({ kind: 'none', reason: 'no car media' });
        const id = 'car:' + t.title + '|' + (t.artist || '') + '|' + (t.duration || 0);
        return Promise.resolve({
            kind: 'track', id: id, title: t.title, artist: t.artist || '',
            artists: t.artist ? [t.artist] : [], album: t.album || '',
            durationMs: t.duration || 0,
            progressMs: t.position === null || t.position === undefined ? 0 : t.position,
            playing: !!t.playing, at: t.positionAt || t.at || Date.now(),
        });
    }
}
module.exports = { CarNowPlaying, IFACES };
