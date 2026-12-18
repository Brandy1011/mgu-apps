'use strict';

// Where the game sound enters the car's AudioManager, in order:
// - GameStationMedia: a source an integrator reserved for GameStation (not on stock firmware).
// - CarLifeMedia (287): Baidu CarLife's source, only used in China. As Moonride (JustAnotherPU) does for
//   its streamed PC sound, GameStation marks it available on the routing side while a game plays
//   (RoutingControlObserver.hookSourceAvailablityStatusChange: without it a connect stays CS_CONNECTING),
//   connects it to the front speakers and plays live PCM into plug:smartx:CarLifeMedia_CF_48_STEREO;
//   afterwards it disconnects its own connection and marks the source unavailable again. Like any
//   entertainment source it takes the speakers over from radio or CarPlay music while it plays.
// A media name alone is not a mapping to a PCM device: the helper must also negotiate the endpoint.
const COMMAND = 'org.genivi.am.commandinterface.CommandControl';
const ROUTING = 'org.genivi.am.routinginterface.RoutingControlObserver';
const SINK = 'MediaSink_Front';
const DEVICE = 'smartx:GameStationMedia_CF_48_STEREO';
const CARLIFE_DEVICE = 'plug:smartx:CarLifeMedia_CF_48_STEREO';
const CANDIDATES = [
    {source: 'GameStationMedia', device: DEVICE, shared: false},
    {source: 'CarLifeMedia', device: CARLIFE_DEVICE, shared: true},
];
const TIMEOUT = 1800;
const ok = r => r && (r.amError === 'E_OK' || r.amError === 0);
const id = n => Number.isInteger(n) && n > 0 && n <= 65535;
const linkId = c => c.mainConnectionID === undefined ? c.connectionID : c.mainConnectionID;
const connected = c => c.connectionState === 'CS_CONNECTED' || c.connectionState === 2;
const live = c => c.connectionState !== 'CS_DISCONNECTED' && c.connectionState !== 4;
const available = row => {
    const a = row.availability;
    const value = a && typeof a === 'object' ? a.availability : a;
    return value === 'A_AVAILABLE' || value === 1;
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function list(signals, proxy, method, keys) {
    const reply = await signals.call(proxy, method, {}, TIMEOUT);
    const key = ok(reply) && keys.find(k => Array.isArray(reply[k]));
    if (!key || reply[key].length > 256 || reply[key].some(row => !row || typeof row !== 'object'))
        throw new Error('AudioManager: ' + method + ' unavailable');
    return reply[key];
}
const sources = (s, p) => list(s, p, 'getListMainSources', ['listMainSources']);
const sinks = (s, p) => list(s, p, 'getListMainSinks', ['listMainSinks']);
const connections = (s, p) => list(s, p, 'getListMainConnections', ['listConnections', 'listMainConnections']);
function unique(rows, name, key) {
    const found = rows.filter(row => row.name === name);
    if (found.length !== 1 || !id(found[0][key]) ||
        rows.filter(row => row[key] === found[0][key]).length !== 1) throw new Error('AudioManager: ' + name + ' missing or ambiguous');
    return found[0];
}

class AudioRoute {
    constructor(signals, options) {
        this.signals = signals;
        this.wait = options && options.wait || delay;
        this.proxy = null;
        this.owner = null;
        this.uncertain = false;
        this.info = {state: 'Idle'};
        this.routing = null;
        this.advertised = null;     // sourceID marked available by us
        this.taken = false;         // the car switched our shared source away: no automatic take-back
        this.shared = false;
    }
    /** Mark sourceID available / unavailable on AudioManager's routing side (as CarLife would). */
    async advertise(sourceID, on) {
        if (!this.routing) {
            const p = await this.signals.proxy(ROUTING, '1');
            if (typeof this.signals.onAvailable === 'function')
                await new Promise(resolve => {
                    const t = setTimeout(resolve, 1500);
                    try { this.signals.onAvailable(p, a => { if (a) { clearTimeout(t); resolve(); } }); } catch (_) { clearTimeout(t); resolve(); }
                });
            this.routing = p;
        }
        await this.signals.call(this.routing, 'hookSourceAvailablityStatusChange',
            {sourceID, availability: {availability: on ? 'A_AVAILABLE' : 'A_UNAVAILABLE', availabilityReason: 0}}, TIMEOUT);
        this.advertised = on ? sourceID : null;
    }
    async unadvertise() {
        if (this.advertised === null) return;
        const sourceID = this.advertised;
        try { await this.advertise(sourceID, false); } catch (_) { this.advertised = null; }
    }
    async links() {
        const links = await connections(this.signals, this.proxy);
        if (links.some(c => !id(c.sourceID) || !id(c.sinkID) || !id(linkId(c)) || c.connectionState === undefined))
            throw new Error('AudioManager: unrecognized connection record');
        return links;
    }
    matches(c) {
        return !!this.owner && linkId(c) === this.owner.id && c.sourceID === this.owner.source && c.sinkID === this.owner.sink;
    }
    foreign(links) {
        // a shared source changes the speakers' source like any media source: only its own other links count
        return links.some(c => live(c) && !this.matches(c) &&
            (c.sourceID === this.info.sourceID || !this.shared && c.sinkID === this.info.sinkID));
    }
    async acquire(allowed, probe) {
        if (this.uncertain) throw new Error('BMW connect unconfirmed; restart after checking the front route');
        if (this.owner) throw new Error('Previous GameStation route release unconfirmed');
        this.info = {state: 'Discovering'};
        if (!this.proxy) {
            let timeout;
            try {
                this.proxy = await Promise.race([
                    Promise.resolve().then(() => this.signals.proxy(COMMAND, '1')),
                    new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('AudioManager discovery timed out')), TIMEOUT); }),
                ]);
            } finally { clearTimeout(timeout); }
        }
        if (!allowed()) return null;
        try { return await this.connectRoute(allowed, probe); }
        finally { if (!this.owner) await this.unadvertise(); }
    }
    async connectRoute(allowed, probe) {
        const rows = await sources(this.signals, this.proxy);
        const pick = CANDIDATES.find(c => rows.filter(row => row.name === c.source).length === 1);
        if (!pick) throw new Error('AudioManager: ' + CANDIDATES.map(c => c.source).join(' / ') + ' missing or ambiguous');
        if (pick.shared && this.taken) throw new Error('Car audio switched to another source: pause and resume the game to take it back');
        const source = unique(rows, pick.source, 'sourceID');
        this.shared = pick.shared;
        Object.assign(this.info, {source: source.name, sourceID: source.sourceID, device: pick.device});
        const sink = unique(await sinks(this.signals, this.proxy), SINK, 'sinkID');
        Object.assign(this.info, {sink: sink.name, sinkID: sink.sinkID});
        if (!available(sink)) throw new Error('BMW front speakers unavailable');
        if (!available(source)) {
            if (!pick.shared) throw new Error('Dedicated BMW audio route unavailable');
            this.info.state = 'Marking ' + pick.source + ' available';
            await this.advertise(source.sourceID, true);
            if (!allowed()) return null;
        }
        if (pick.shared) {
            // a connection of this source left by a crash or a power-off (no other app uses it outside China)
            for (const c of (await this.links()).filter(c => c.sourceID === source.sourceID && live(c) && !this.matches(c)))
                await this.signals.call(this.proxy, 'disconnect', {mainConnectionID: linkId(c)}, TIMEOUT);
        }
        // Reject every occupied or transitional state and never restore another app's route.
        if (this.foreign(await this.links())) throw new Error('BMW audio source or front sink occupied');
        if (!allowed()) return null;
        // A dedicated endpoint is checked before it is routed. The shared CarLifeMedia port only comes up
        // once AudioManager has connected the source (as Moonride does it: connect, then open): probed before
        // the connect it never answers (0.16.3 on a G20: 'probe timed out' every time). It is checked below.
        if (!pick.shared) {
            this.info.state = 'Checking ALSA endpoint';
            await probe(pick.device);
            if (!allowed()) return null;
        }
        const before = await this.links();
        if (this.foreign(before)) throw new Error('BMW audio source or front sink occupied');
        if (!allowed()) return null;
        this.info.state = 'Connecting';
        let response;
        try {
            response = await this.signals.call(this.proxy, 'connect', {sourceID: source.sourceID, sinkID: sink.sinkID}, TIMEOUT);
        } catch (_) {
            this.uncertain = true;
            throw new Error('BMW connect unconfirmed; unknown routes are left untouched');
        }
        if (!ok(response) || !id(response.mainConnectionID) || before.some(c => linkId(c) === response.mainConnectionID))
            throw new Error('AudioManager did not confirm a new GameStation connection');
        this.owner = {id: response.mainConnectionID, source: source.sourceID, sink: sink.sinkID};
        this.info.connectionID = this.owner.id;
        for (let i = 0; i < 8 && allowed(); i++) {
            if (await this.check(true)) {
                if (!allowed()) return null;
                if (pick.shared) {
                    this.info.state = 'Checking ALSA endpoint';
                    try { await probe(pick.device); }
                    catch (e) {                    // nothing of ours stays connected or marked available
                        try { await this.release(); } catch (_) { /* reported by the next acquire */ }
                        throw e;
                    }
                    if (!allowed()) return null;
                    this.info.state = 'Connected';
                }
                return pick.device;
            }
            if (i < 7) await this.wait(180);
        }
        if (allowed()) throw new Error('BMW GameStation audio connection timed out');
        return null;
    }
    async check(starting) {
        const links = await this.links();
        if (this.foreign(links)) throw new Error('Another BMW audio route is active');
        const own = links.find(c => this.matches(c));
        this.info.state = own && connected(own) ? 'Connected' : 'Connecting / unavailable';
        // the driver picked radio or CarPlay: our shared source was switched away; it stays theirs
        if (!starting && this.shared && (!own || !live(own))) {
            this.taken = true;
            throw new Error('Car audio switched to another source: pause and resume the game to take it back');
        }
        return !!own && connected(own);
    }
    async release() {
        if (!this.owner) return this.unadvertise();
        this.info.state = 'Releasing';
        const {id} = this.owner;
        if ((await this.links()).some(c => this.matches(c) && live(c))) {
            const reply = await this.signals.call(this.proxy, 'disconnect', {mainConnectionID: id}, TIMEOUT);
            if (!ok(reply)) throw new Error('GameStation route disconnect refused');
            for (let i = 0; i < 3; i++) {
                if (!(await this.links()).some(c => this.matches(c) && live(c))) break;
                if (i === 2) throw new Error('GameStation route release unconfirmed');
                await this.wait(120);
            }
        }
        this.owner = null;
        this.info.connectionID = null;
        this.info.state = 'Released';
        await this.unadvertise();
    }
}

async function readFrontSource(signals) {
    const proxy = await signals.proxy(COMMAND, '1');
    const all = await sources(signals, proxy);
    const front = (await sinks(signals, proxy)).filter(row => row.name === SINK);
    const links = await connections(signals, proxy);
    if (front.length !== 1) return 'Front sink unavailable';
    return links.filter(row => row.sinkID === front[0].sinkID && connected(row))
        .map(row => {
            const source = all.find(s => s.sourceID === row.sourceID);
            return source ? source.name : String(row.sourceID);
        }).join(', ') || 'No active front route';
}

module.exports = {AudioRoute, readFrontSource, DEVICE, CARLIFE_DEVICE, CANDIDATES};
