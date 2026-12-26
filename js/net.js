// PeerJS transport, the same technique Arborism uses: WebRTC data channels, no game server.
// The public PeerJS signaling server introduces the peers under an id made from the room code;
// after that, data flows browser to browser. Star topology: every guest connects only to the host.
// Peer is the global from vendor/peerjs.
//
// URL overrides (also as in Arborism): ?signal=host:port uses another PeerServer (e.g. a local
// `npx peerjs --port 9000`), ?ice=<json array of RTCIceServer> sets STUN/TURN servers.

const PREFIX = 'crossfire-chess-';
const PART = '~part', PART_LEN = 60000; // a data channel message tops out around 256 kB; long ones go in parts

function peerOptions() {
  const q = new URLSearchParams(location.search), o = { debug: 1 };
  const sig = q.get('signal');
  if (sig) {
    const [host, port] = sig.split(':');
    o.host = host; o.port = +(port || 443); o.path = '/';
    o.secure = !(host === 'localhost' || host === '127.0.0.1') && o.port === 443;
  }
  const ice = q.get('ice');
  if (ice) { try { o.config = { iceServers: JSON.parse(ice) }; } catch { console.warn('bad ?ice='); } }
  return o;
}

function frames(obj) {
  const s = JSON.stringify(obj);
  if (s.length <= PART_LEN) return [s];
  const n = Math.ceil(s.length / PART_LEN), out = [];
  for (let i = 0; i < n; i++) out.push(PART + JSON.stringify([i, n, s.slice(i * PART_LEN, (i + 1) * PART_LEN)]));
  return out;
}

// Hand a whole message to deliver once all of its parts are in (st keeps the parts so far).
function take(st, d, deliver) {
  if (typeof d !== 'string') return;
  if (d.startsWith(PART)) {
    let i, n, s;
    try { [i, n, s] = JSON.parse(d.slice(PART.length)); } catch { return; }
    if (i === 0) st.parts = [];
    if (!st.parts || st.parts.length !== i) { st.parts = null; return; }
    st.parts.push(s);
    if (i < n - 1) return;
    d = st.parts.join(''); st.parts = null;
  }
  let m;
  try { m = JSON.parse(d); } catch { return; }
  deliver(m);
}

export class Net {
  constructor() {
    this.peer = null;
    this.isHost = false;
    this.clients = new Map(); // remote peer id -> { conn, meta }
    this.conn = null;         // guest side: the connection to the host
    this.onJoin = () => {}; this.onLeave = () => {}; this.onClientData = () => {};
    this.onHostData = () => {}; this.onLost = () => {};
  }

  get id() { return this.peer?.id; }
  static peerId(room) { return PREFIX + room; }

  silence() { this.onJoin = this.onLeave = this.onClientData = this.onHostData = this.onLost = () => {}; }

  /** Host: say goodbye, so guests know not to try to reconnect, then close once that has gone out. */
  endRoom(msg) {
    this.silence();
    this.broadcast(msg);
    setTimeout(() => this.close(), 500);
  }

  close() {
    this.silence();
    for (const c of this.clients.values()) { try { c.conn.close(); } catch { /* gone */ } }
    this.clients.clear();
    try { this.conn?.close(); } catch { /* gone */ }
    this.conn = null;
    if (this.peer && !this.peer.destroyed) this.peer.destroy();
    this.peer = null;
  }

  host(room) {
    this.isHost = true;
    return new Promise((resolve, reject) => {
      const peer = this.peer = new Peer(Net.peerId(room), peerOptions());
      let opened = false;
      peer.on('open', () => { opened = true; resolve(); });
      // Before the room is registered any error is fatal; afterwards guests stay connected without signaling.
      peer.on('error', (e) => { if (!opened) { peer.destroy(); reject(e); } else console.warn('signaling:', e.type); });
      peer.on('disconnected', () => { if (opened) setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 5000); });
      peer.on('connection', (conn) => {
        const key = conn.peer, c = { conn, meta: conn.metadata || {} }, rx = {};
        conn.on('open', () => { this.clients.set(key, c); this.onJoin(key, c); });
        conn.on('data', (d) => take(rx, d, (m) => this.onClientData(key, c, m)));
        const gone = () => { if (this.clients.get(key) === c) { this.clients.delete(key); this.onLeave(key, c); } };
        conn.on('close', gone); conn.on('error', gone);
      });
    });
  }

  join(room, meta, timeoutMs = 20000) {
    this.isHost = false;
    return new Promise((resolve, reject) => {
      const peer = this.peer = new Peer(undefined, peerOptions());
      let done = false;
      const fail = (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } };
      const timer = setTimeout(() => fail(new Error('timed out: the host may be unreachable from your network')), timeoutMs);
      // Once connected to the host, losing the signaling server doesn't matter to a guest.
      peer.on('error', (e) => { if (done) console.warn('signaling:', e.type); else fail(e); });
      peer.on('open', () => {
        const conn = this.conn = peer.connect(Net.peerId(room), { label: 'rel', reliable: true, serialization: 'raw', metadata: meta || null });
        const rx = {};
        let open = false;
        const lost = () => { if (open) { open = false; this.onLost(); } };
        conn.on('open', () => { if (done) return; open = done = true; clearTimeout(timer); resolve(); });
        conn.on('data', (d) => take(rx, d, (m) => this.onHostData(m)));
        conn.on('close', lost);
        conn.on('error', (e) => { fail(e); lost(); });
      });
    });
  }

  static post(conn, fs) { if (conn?.open) for (const f of fs) conn.send(f); }
  sendTo(key, obj) { const c = this.clients.get(key); if (c) Net.post(c.conn, frames(obj)); }
  broadcast(obj) { const fs = frames(obj); for (const c of this.clients.values()) Net.post(c.conn, fs); }
  send(obj) { Net.post(this.conn, frames(obj)); } // guest -> host
  kick(key) { const c = this.clients.get(key); if (c) { try { c.conn.close(); } catch { /* gone */ } } }
}
