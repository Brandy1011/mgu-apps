'use strict';
/*
 * Spotify web playlist sync. The user signs in on open.spotify.com on the
 * phone, shares a playlist link, and pastes it into the companion page.
 * We read only the public embed page's track list (title/artist/duration);
 * no Spotify credentials or tokens ever reach the car, and no Spotify
 * audio stream is played - each track is resolved to a true FLAC from
 * Kugou/Kuwo/Migu by the existing sources chain. OAuth redirect back to a
 * LAN address is not accepted by Spotify, hence the share-link route.
 * Playlists must be public or unlisted (link-shared); Liked Songs and
 * fully private playlists have no share link and cannot sync this way.
 */

function playlistId(input) {
    const s = String(input || '').trim();
    let m = /open\.spotify\.com\/(?:intl-[a-z]{2}\/)?playlist\/([A-Za-z0-9]{22})/.exec(s);
    if (m) return m[1];
    m = /spotify:playlist:([A-Za-z0-9]{22})/.exec(s);
    if (m) return m[1];
    if (/^[A-Za-z0-9]{22}$/.test(s)) return s;
    return null;
}

function parseEmbed(html) {
    const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(String(html || ''));
    if (!m) return null;
    let data;
    try { data = JSON.parse(m[1]); } catch (_) { return null; }
    const entity = data && data.props && data.props.pageProps && data.props.pageProps.state &&
        data.props.pageProps.state.data && data.props.pageProps.state.data.entity;
    if (!entity || !Array.isArray(entity.trackList)) return null;
    const tracks = entity.trackList
        .filter(t => t && t.title && t.entityType !== 'episode')
        .map(t => ({
            title: String(t.title),
            // subtitle joins artists with ",\u00a0"; normalise for matching/display
            artist: String(t.subtitle || '').replace(/\u00a0/g, ' '),
            duration: Math.round((Number(t.duration) || 0) / 1000),
            source: 'Spotify',
            spotify: true,
            spotifyId: (String(t.uri || '').match(/spotify:track:([A-Za-z0-9]{22})/) || [])[1] || '',
        }));
    return { id: String(entity.id || ''), name: String(entity.title || entity.name || 'Spotify 歌单'),
        tracks };
}

async function fetchPlaylist(uplink, input) {
    const id = playlistId(input);
    if (!id) throw new Error('不是 Spotify 歌单链接');
    const r = await uplink.request('https://open.spotify.com/embed/playlist/' + id,
        { maxBody: 4 * 1024 * 1024, timeoutMs: 30000 });
    if (r.status === 404) throw new Error('歌单不存在或未公开');
    if (r.status < 200 || r.status >= 300) throw new Error('Spotify HTTP ' + r.status);
    const parsed = parseEmbed(r.body.toString('utf8'));
    if (!parsed || !parsed.tracks.length) throw new Error('歌单为空或未公开');
    parsed.id = id;
    parsed.at = Date.now();
    return parsed;
}

module.exports = { playlistId, parseEmbed, fetchPlaylist };
