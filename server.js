'use strict';
/*
  RAZE game server — no dependencies, just Node 18+.
  - serves the game (index.html, next to this file)
  - /ws: a WebSocket for online rooms (1v1 arena, duo climb), the leaderboards and player ids
  Settings (environment variables):
    PORT        port to listen on (hosts set this for you)
    OWNER_KEY   your secret owner password. Open the site once with ?owner=<key> to unlock the owner vault
    DATA_DIR    folder for leaderboards (default ./data). Point it at a persistent disk to keep times between restarts
    UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
                keep the leaderboards in a free Upstash Redis database instead of on disk
                (use this on hosts like Render's free plan, whose disk is wiped when the server sleeps)
  Anti-cheat: a time only goes on a leaderboard together with the run behind it, and the server checks that
  run (verify.js, against the courses in courses.json) and that it took at least that long in real time.
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { verifyRun, fingerprint, copied, decode } = require('./verify');

const PORT = Number(process.env.PORT) || 8080;
const PUBLIC = path.resolve(process.env.PUBLIC_DIR || __dirname);
const SERVE_EXT = new Set(['.html', '.png', '.jpg', '.jpeg', '.svg', '.ico', '.webp', '.mp3', '.ogg', '.m4a']);   // never the server code or the data
const MUSIC_LIST = '/music/tracks.json';   // the one JSON file served: which licensed tracks replace the built-in music
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const DATA_FILE = path.join(DATA_DIR, 'raze-data.json');
const OWNER_KEY = String(process.env.OWNER_KEY || '');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const LIMITS = {
  msgBytes: 400 * 1024,     // biggest single message a client may send (a long ghost run is the biggest)
  byteRate: 256 * 1024, byteBurst: 1024 * 1024,   // bytes per second a client may send (token bucket)
  presBytes: 4096,          // biggest presence object
  connsPerIp: Number(process.env.MAX_CONNS_PER_IP) || 40,   // schools and homes share one address
  roomsPerConn: 6,
  peersPerRoom: 16,         // match rooms; the lobby has no cap
  docsPerBoard: 5000,
  ghostBytes: 380 * 1024,   // biggest stored ghost
  ghostCache: 400,          // ghosts kept in memory
  rate: 90, burst: 240,     // messages per second a client may send (token bucket)
  sendBuffer: 2 * 1024 * 1024
};
const ROOM_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/;
const BOARD_RE = /^scores([2-9]|10)?$/;
const GHOST_RE = /^ghosts([2-9]|10)?$/;
const MP_RE = /^(arena|duo)$/;   // online boards: 1v1 wins and Duo Climb team times
const UID_RE = /^u-[a-f0-9]{20}$/;
let COURSES = null;   // what runs are checked against; without it no new times can be posted
try { COURSES = JSON.parse(fs.readFileSync(path.join(__dirname, 'courses.json'), 'utf8')); } catch (e) { console.log('*** courses.json is missing or broken: new times will be refused until it is uploaded next to server.js ***'); }

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => { const x = sha(a), y = sha(b); return crypto.timingSafeEqual(x, y); };

/* ---------------- storage ---------------- */
// DATA = { v, secret, boards: { scores: { uid: { time, falls, nick, at, v } }, scores2: … }, ghosts: { ghosts: { uid: run } } }
// With Upstash each ghost is its own key (raze:g:<board>:<uid>) and only the ones being raced are kept in memory.
let DATA = { v: 1, secret: '', boards: {}, ghosts: {} };
const REDIS = process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
  ? { url: process.env.UPSTASH_REDIS_REST_URL.replace(/\/+$/, ''), token: process.env.UPSTASH_REDIS_REST_TOKEN } : null;
let storeOk = true;           // false if the database couldn't be read: then we never overwrite it
const dirty = new Set();      // 'meta' or a board name
async function redis(cmd) {
  const r = await fetch(REDIS.url, { method: 'POST', headers: { authorization: 'Bearer ' + REDIS.token, 'content-type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error('redis ' + r.status + ' ' + (j.error || ''));
  return j.result;
}
const BOARDS = ['scores', ...Array.from({ length: 9 }, (_, i) => 'scores' + (i + 2)), 'arena', 'duo'];
async function loadData() {
  if (!REDIS) {
    try { DATA = Object.assign(DATA, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); log('loaded', DATA_FILE); } catch (e) { log('starting with empty data in', DATA_DIR); }
  } else {
    let tries = 0;
    for (;;) {
      try {
        const meta = await redis(['GET', 'raze:meta']);
        if (meta) Object.assign(DATA, JSON.parse(meta));
        for (const b of BOARDS) { const v = await redis(['GET', 'raze:b:' + b]); if (v) DATA.boards[b] = JSON.parse(v); }
        log('loaded leaderboards from Upstash'); break;
      } catch (e) {
        if (++tries >= 6) { storeOk = false; log('COULD NOT READ UPSTASH (' + e.message + '). Running without saving so nothing gets overwritten. Check the URL and token.'); break; }
        await new Promise(r => setTimeout(r, 1000 * tries));
      }
    }
  }
  delete DATA.names;
  if (!DATA.secret) { DATA.secret = crypto.randomBytes(32).toString('hex'); dirty.add('meta'); save(); }
}
let saveT = null, saving = false;
function save(name) {
  if (name) dirty.add(name);
  if (saveT || !storeOk) return;
  saveT = setTimeout(flush, REDIS ? 2000 : 1500);
}
async function flush() {
  saveT = null; if (saving) { save(); return; }
  saving = true;
  try {
    if (REDIS) {
      const todo = [...dirty]; dirty.clear();
      try {
        for (const k of todo) {
          if (k === 'meta') await redis(['SET', 'raze:meta', JSON.stringify({ v: DATA.v, secret: DATA.secret })]);
          else if (k.startsWith('g:')) { const [, c, id] = k.split(':'), g = ghostMem.get(c + ':' + id); await redis(g ? ['SET', 'raze:g:' + c + ':' + id, JSON.stringify(g)] : ['DEL', 'raze:g:' + c + ':' + id]); }
          else await redis(['SET', 'raze:b:' + k, JSON.stringify(DATA.boards[k] || {})]);
        }
      } catch (e) { for (const k of todo) dirty.add(k); log('save failed', e.message); setTimeout(() => save(), 5000); }
    } else {
      dirty.clear();
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(DATA));
      fs.renameSync(tmp, DATA_FILE);
    }
  } catch (e) { log('save failed', e.message); }
  saving = false;
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { if (saveT) { clearTimeout(saveT); await flush(); } process.exit(0); });

/* player ids are signed by the server, so nobody can post times as somebody else */
const tokenFor = uid => crypto.createHmac('sha256', DATA.secret).update(uid).digest('hex').slice(0, 40);
/* the owner's browser keeps this instead of the owner password; changing OWNER_KEY signs every browser out */
const ownerTok = () => crypto.createHmac('sha256', DATA.secret).update('owner|' + OWNER_KEY).digest('hex').slice(0, 48);
const ownerFails = new Map(); let ownerFailsAll = [];
function ownerTry(ip, key, otok) {
  if (!OWNER_KEY || (!key && !otok)) return false;
  if (typeof otok === 'string' && otok.length === 48 && same(otok, ownerTok())) return true;   // a pass the server issued (can't be guessed)
  if (typeof key !== 'string' || !key) return false;
  const now = Date.now(), f = ownerFails.get(ip);
  ownerFailsAll = ownerFailsAll.filter(t => now - t < 10 * 60e3);
  if ((f && f.n >= 5 && now < f.until) || ownerFailsAll.length >= 30) return false;   // too many wrong tries: owner login is off for a while
  if (same(key, OWNER_KEY)) { ownerFails.delete(ip); return true; }
  const g = f && now < f.until ? f : { n: 0, until: 0 }; g.n++; g.until = now + 15 * 60e3; ownerFails.set(ip, g); ownerFailsAll.push(now);
  if (ownerFails.size > 5000) for (const [k, v] of ownerFails) if (now > v.until) ownerFails.delete(k);
  log('wrong owner key from', ip.replace(/[.:][^.:]*$/, '.*'));
  return false;
}
const newUid = () => 'u-' + crypto.randomBytes(10).toString('hex');

/* ---------------- static files ---------------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4' };
const fileCache = new Map();
function loadFile(fp) {
  let st; try { st = fs.statSync(fp); } catch (e) { return null; }
  if (!st.isFile()) return null;
  const c = fileCache.get(fp);
  if (c && c.mtime === st.mtimeMs) return c;
  const raw = fs.readFileSync(fp), type = TYPES[path.extname(fp).toLowerCase()] || 'application/octet-stream';
  const gz = /text|javascript|json|svg/.test(type) ? zlib.gzipSync(raw, { level: 9 }) : null;
  const f = { raw, gz, type, mtime: st.mtimeMs, etag: '"' + crypto.createHash('sha1').update(raw).digest('base64').slice(0, 20) + '"' };
  if (type.startsWith('text/html')) {   // only the page's own scripts may run: each one is allowed by its exact hash
    const hashes = []; const re = /<script>([\s\S]*?)<\/script>/g; let m;
    while ((m = re.exec(raw.toString('utf8')))) hashes.push("'sha256-" + crypto.createHash('sha256').update(m[1], 'utf8').digest('base64') + "'");
    f.scripts = hashes.join(' ');
  }
  fileCache.set(fp, f); return f;
}
function securityHeaders(req, f) {
  const h = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'x-frame-options': 'DENY', 'cross-origin-opener-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()' };
  if (String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') h['strict-transport-security'] = 'max-age=31536000';
  if (f.scripts != null) {
    const host = String(req.headers.host || '').replace(/[^a-z0-9.:\-\[\]]/gi, '');
    h['content-security-policy'] = ["default-src 'self'", "script-src " + (f.scripts || "'none'"), "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:", "img-src 'self' data: blob:", "media-src 'self' data: blob:",
      "connect-src 'self'" + (host ? ' wss://' + host + ' ws://' + host : ''), "worker-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"].join('; ');
  }
  return h;
}
function serve(req, res) {
  let u;
  try { u = new URL(req.url, 'http://x'); } catch (e) { res.writeHead(400).end(); return; }
  if (u.pathname === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
  let p; try { p = decodeURIComponent(u.pathname); } catch (e) { res.writeHead(400).end(); return; }
  if (p.endsWith('/')) p += 'index.html';
  const fp = path.resolve(PUBLIC, '.' + path.posix.normalize(p));
  if (!fp.startsWith(PUBLIC + path.sep) || fp.startsWith(DATA_DIR + path.sep) || !(SERVE_EXT.has(path.extname(fp).toLowerCase()) || p === MUSIC_LIST) || path.basename(fp).startsWith('.')) { res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found'); return; }
  const f = loadFile(fp);
  if (!f) { res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found'); return; }
  const h = Object.assign({ 'content-type': f.type, etag: f.etag, 'cache-control': f.type.startsWith('text/html') ? 'no-cache' : 'public, max-age=3600', vary: 'accept-encoding' }, securityHeaders(req, f));
  if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, h).end(); return; }
  const useGz = f.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const body = useGz ? f.gz : f.raw;
  if (useGz) h['content-encoding'] = 'gzip';
  h['content-length'] = body.length;
  res.writeHead(200, h); if (req.method === 'HEAD') res.end(); else res.end(body);
}

/* ---------------- websocket plumbing ---------------- */
const conns = new Set(), perIp = new Map();
function frame(op, payload) {
  const n = payload.length; let h;
  if (n < 126) h = Buffer.from([0x80 | op, n]);
  else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeUInt32BE(0, 2); h.writeUInt32BE(n, 6); }
  return Buffer.concat([h, payload]);
}
class Conn {
  constructor(sock, ip) {
    this.sock = sock; this.ip = ip; this.buf = Buffer.alloc(0); this.frags = null; this.fragOp = 0; this.dead = false; this.alive = true;
    this.uid = null; this.owner = false; this.peer = 'p' + crypto.randomBytes(5).toString('hex');
    this.rooms = new Set(); this.subs = new Set(); this.tokens = LIMITS.burst; this.btokens = LIMITS.byteBurst; this.lastFill = Date.now(); this.dropped = 0;
    sock.setNoDelay(true);
    sock.on('data', d => this.onData(d));
    sock.on('close', () => this.cleanup());
    sock.on('error', () => this.cleanup());
  }
  onData(chunk) {
    if (this.dead) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f, off = 2;
      if (!masked) return this.close(1002);
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; if (b.readUInt32BE(2) !== 0) return this.close(1009); len = b.readUInt32BE(6); off = 10; }
      if (len > LIMITS.msgBytes) return this.close(1009);
      if (b.length < off + 4 + len) return;
      const mk = b.subarray(off, off + 4), data = Buffer.allocUnsafe(len), s = off + 4;
      for (let i = 0; i < len; i++) data[i] = b[s + i] ^ mk[i & 3];
      this.buf = b.length > s + len ? Buffer.from(b.subarray(s + len)) : Buffer.alloc(0);
      if (op === 0x8) return this.close(1000);
      if (op === 0x9) { this.raw(frame(0xA, data)); continue; }
      if (op === 0xA) { this.alive = true; continue; }
      if (op === 0x1 || op === 0x2) {
        if (this.frags) return this.close(1002);
        if (fin) this.onMsg(op, data); else { this.frags = [data]; this.fragOp = op; }
        continue;
      }
      if (op === 0x0) {
        if (!this.frags) return this.close(1002);
        this.frags.push(data);
        if (this.frags.reduce((a, x) => a + x.length, 0) > LIMITS.msgBytes) return this.close(1009);
        if (fin) { const all = Buffer.concat(this.frags); this.frags = null; this.onMsg(this.fragOp, all); }
        continue;
      }
      return this.close(1002);
    }
  }
  raw(buf) {
    if (this.dead) return;
    if (this.sock.writableLength > LIMITS.sendBuffer) { this.close(1008); return; }
    this.sock.write(buf);
  }
  sendStr(s) { this.raw(frame(0x1, Buffer.from(s))); }
  send(m) { this.sendStr(JSON.stringify(m)); }
  close(code) {
    if (this.dead) return;
    const b = Buffer.alloc(2); b.writeUInt16BE(code || 1000, 0);
    try { this.sock.write(frame(0x8, b)); } catch (e) {}
    this.cleanup();
    setTimeout(() => this.sock.destroy(), 200);
  }
  cleanup() {
    if (this.dead) return; this.dead = true;
    conns.delete(this);
    const n = (perIp.get(this.ip) || 1) - 1; if (n > 0) perIp.set(this.ip, n); else perIp.delete(this.ip);
    for (const r of [...this.rooms]) leaveRoom(this, r);
    for (const c of this.subs) { const s = boardSubs.get(c); if (s) { s.delete(this); if (!s.size) boardSubs.delete(c); } }
    this.subs.clear();
  }
  allow(bytes) {
    const now = Date.now(), dt = (now - this.lastFill) / 1000;
    this.tokens = Math.min(LIMITS.burst, this.tokens + dt * LIMITS.rate); this.btokens = Math.min(LIMITS.byteBurst, this.btokens + dt * LIMITS.byteRate); this.lastFill = now;
    if (this.tokens < 1 || this.btokens < bytes) { if (++this.dropped > 2000) this.close(1008); return false; }
    this.tokens -= 1; this.btokens -= bytes; return true;
  }
  onMsg(op, data) {
    if (op !== 0x1 || !this.allow(data.length)) return;
    let m; try { m = JSON.parse(data.toString('utf8')); } catch (e) { return; }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;
    if (!this.uid && m.t !== 'hello') return;
    try { handle(this, m, data.length); } catch (e) { log('handler error', e && e.stack || e); }
  }
}
function reply(c, m, ok, extra) { if (m.q != null) c.send(Object.assign({ t: 'res', q: m.q, ok: ok ? 1 : 0 }, extra || {})); }
const fail = (c, m, code, why) => reply(c, m, false, why ? { code, why } : { code });

/* ---------------- rooms (presence relay) ---------------- */
const rooms = new Map(); // name -> Map(conn -> { p, s, at })
const roomSeen = new Map(); // match room -> Map(uid -> when they joined): who really played whom
function roomPeers(name, except) {
  const R = rooms.get(name), out = [];
  if (R) for (const [c, rec] of R) if (c !== except) out.push({ peer: c.peer, by: c.uid, p: rec.p, at: rec.at });
  return out;
}
function bcast(name, str, except) { const R = rooms.get(name); if (R) for (const c of R.keys()) if (c !== except) c.sendStr(str); }
function joinRoom(c, name, q) {
  if (typeof name !== 'string' || !ROOM_RE.test(name)) return fail(c, { q }, 'invalid_argument');
  if (c.rooms.has(name)) { c.send({ t: 'joined', q, r: name, peers: roomPeers(name, c) }); return; }
  if (c.rooms.size >= LIMITS.roomsPerConn) return fail(c, { q }, 'resource_exhausted');
  let R = rooms.get(name);
  if (R && name !== 'lobby' && R.size >= LIMITS.peersPerRoom) return fail(c, { q }, 'resource_exhausted');
  if (!R) { R = new Map(); rooms.set(name, R); }
  const rec = { p: {}, s: '{}', at: Date.now() };
  R.set(c, rec); c.rooms.add(name);
  if (name !== 'lobby') {
    let seen = roomSeen.get(name); if (!seen) { seen = new Map(); roomSeen.set(name, seen); }
    const t = seen.get(c.uid); if (!t || Date.now() - t > 2 * 3600e3) seen.set(c.uid, Date.now());
    while (roomSeen.size > 5000) roomSeen.delete(roomSeen.keys().next().value);
  }
  c.send({ t: 'joined', q, r: name, peers: roomPeers(name, c) });
  bcast(name, JSON.stringify({ t: 'peer+', r: name, peer: c.peer, by: c.uid, p: {}, at: rec.at }), c);
}
function leaveRoom(c, name) {
  const R = rooms.get(name); c.rooms.delete(name);
  if (!R || !R.has(c)) return;
  R.delete(c);
  if (!R.size) rooms.delete(name);
  else bcast(name, JSON.stringify({ t: 'peer-', r: name, peer: c.peer }));
}
function setPresence(c, name, p, bytes) {
  const R = rooms.get(name); if (!R || !R.has(c)) return;
  if (!p || typeof p !== 'object' || Array.isArray(p) || bytes > LIMITS.presBytes + 200) return;
  const rec = R.get(c); rec.p = p; rec.at = Date.now();
  bcast(name, JSON.stringify({ t: 'pres', r: name, peer: c.peer, p, at: rec.at }), c);
}

/* ---------------- leaderboards ---------------- */
const boardSubs = new Map(); // board -> Set(conn)
const snapT = new Map();
function board(name) { return DATA.boards[name] || (DATA.boards[name] = {}); }
function snapStr(name) {
  const B = DATA.boards[name] || {};
  const docs = Object.entries(B).sort(name === 'arena' ? (a, b) => (b[1].w - a[1].w) || (a[1].l - b[1].l) : (a, b) => a[1].time - b[1].time).slice(0, 500);
  return JSON.stringify({ t: 'snap', c: name, docs });
}
function changed(name) {
  if (snapT.has(name)) return;
  snapT.set(name, setTimeout(() => { snapT.delete(name); const s = boardSubs.get(name); if (s && s.size) { const str = snapStr(name); for (const c of s) c.sendStr(str); } }, 120));
  save(name);
}
const cleanNick = s => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
function checkDoc(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  for (const k of Object.keys(v)) if (!['time', 'falls', 'nick', 'at', 'v'].includes(k)) return null;
  const time = Number(v.time), falls = Number(v.falls || 0);
  if (!isFinite(time) || time < 15 || time >= 36000) return null;
  if (!Number.isInteger(falls) || falls < 0 || falls > 1e6) return null;
  const out = { time: Math.round(time * 100) / 100, falls, nick: cleanNick(v.nick) };
  out.at = typeof v.at === 'string' ? v.at.slice(0, 40) : new Date().toISOString();
  if (v.v != null) { const cv = Number(v.v); if (!Number.isInteger(cv) || cv < 0 || cv > 1000) return null; out.v = cv; }   // course version
  return out;
}
/* ---------------- ghosts: a recorded run for each leaderboard time ---------------- */
const ghostMem = new Map();   // 'ghosts2:u-…' -> run (null = known missing); with Upstash this is a cache
const ghostKey = (c, id) => c + ':' + id;
function ghostRemember(c, id, g) {
  const k = ghostKey(c, id); ghostMem.delete(k); ghostMem.set(k, g);
  if (REDIS) while (ghostMem.size > LIMITS.ghostCache) { const old = ghostMem.keys().next().value; if (dirty.has('g:' + old)) break; ghostMem.delete(old); }
}
async function ghostGet(c, id) {
  const k = ghostKey(c, id);
  if (ghostMem.has(k)) { const g = ghostMem.get(k); ghostMem.delete(k); ghostMem.set(k, g); return g; }
  if (!REDIS) return (DATA.ghosts[c] || {})[id] || null;
  const raw = await redis(['GET', 'raze:g:' + c + ':' + id]);
  const g = raw ? JSON.parse(raw) : null; ghostRemember(c, id, g); return g;
}
function ghostPut(c, id, g) {
  if (REDIS) { ghostRemember(c, id, g); save('g:' + c + ':' + id); return; }
  const G = DATA.ghosts[c] || (DATA.ghosts[c] = {});
  if (g) G[id] = g; else delete G[id];
  ghostMem.set(ghostKey(c, id), g); save('ghosts');
}
function checkGhost(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  for (const k of Object.keys(v)) if (!['v', 'hz', 'n', 'lv', 't', 'sp', 'c', 'd', 'nick', 'cv', 'k', 'kf'].includes(k)) return null;
  const n = Number(v.n), t = Number(v.t), hz = Number(v.hz);
  if (!Number.isInteger(n) || n < 2 || n > 20 * 60 * 30 || !isFinite(t) || t <= 0 || t > 36000 || !(hz > 0 && hz <= 120)) return null;
  if (typeof v.d !== 'string' || v.d.length > LIMITS.ghostBytes || !/^[A-Za-z0-9+/=]*$/.test(v.d)) return null;
  if (v.sp != null && (!Array.isArray(v.sp) || v.sp.length > 64 || v.sp.some(x => x !== null && !isFinite(Number(x))))) return null;
  return { v: Number(v.v) || 1, hz, n, lv: String(v.lv || '').slice(0, 32), t, sp: (v.sp || []).map(x => x === null ? null : Number(x)), c: v.c ? 1 : 0, d: v.d,
    nick: cleanNick(v.nick), cv: v.cv == null ? undefined : Number(v.cv),
    k: typeof v.k === 'string' && /^[a-z0-9]{1,16}$/.test(v.k) ? v.k : undefined, kf: Number.isInteger(v.kf) && v.kf >= 0 && v.kf < 64 ? v.kf : undefined };
}
async function ghostOp(c, m) {
  const name = m.c, id = m.d;
  if (m.t === 'sub') { c.sendStr(JSON.stringify({ t: 'snap', c: name, docs: [] })); return; }
  if (m.t === 'unsub') return;
  if (typeof id !== 'string' || !/^u-[a-f0-9]{6,40}$/.test(id)) return fail(c, m, 'invalid_argument');
  if (m.t === 'get') { try { return reply(c, m, true, { v: await ghostGet(name, id) }); } catch (e) { return fail(c, m, 'unavailable'); } }
  if (m.t === 'del') {
    if (id !== c.uid && !c.owner) return fail(c, m, 'permission_denied');
    ghostPut(name, id, null); return reply(c, m, true);
  }
  return fail(c, m, 'permission_denied', 'use_run');   // a ghost only arrives together with its time ('run')
}
function boardOp(c, m) {
  const name = m.c, id = m.d;
  if (typeof name === 'string' && GHOST_RE.test(name)) { ghostOp(c, m).catch(e => { log('ghost error', e && e.message); fail(c, m, 'unavailable'); }); return; }
  const mp = typeof name === 'string' && MP_RE.test(name);
  if (typeof name !== 'string' || (!BOARD_RE.test(name) && !mp)) return fail(c, m, 'not_found');
  if (m.t === 'sub') {
    c.subs.add(name); let s = boardSubs.get(name); if (!s) boardSubs.set(name, s = new Set()); s.add(c);
    c.sendStr(snapStr(name)); return;
  }
  if (m.t === 'unsub') { c.subs.delete(name); const s = boardSubs.get(name); if (s) { s.delete(c); if (!s.size) boardSubs.delete(name); } return; }
  if (typeof id !== 'string' || !/^u-[a-f0-9]{6,40}$/.test(id)) return fail(c, m, 'invalid_argument');
  const B = DATA.boards[name];
  if (m.t === 'get') return reply(c, m, true, { v: (B && B[id]) || null });
  if (m.t === 'del') {
    if (id !== c.uid && !c.owner) return fail(c, m, 'permission_denied');
    if (B && B[id]) { delete B[id]; changed(name); if (!mp) ghostPut(name.replace('scores', 'ghosts'), id, null); }
    return reply(c, m, true);
  }
  if (id !== c.uid) return fail(c, m, 'permission_denied');
  let v;
  if (m.t === 'set') return fail(c, m, 'permission_denied', mp ? 'use_mres' : 'use_run');   // times only go up with the run behind them
  else if (m.t === 'update') {   // renaming yourself is the only change you can make to a time
    if (!B || !B[id]) return fail(c, m, 'not_found');
    if (!m.v || typeof m.v !== 'object' || Object.keys(m.v).some(k => k !== 'nick')) return fail(c, m, 'failed_precondition');
    v = mp ? Object.assign({}, B[id], { nick: cleanNick(m.v.nick) }) : checkDoc(Object.assign({}, B[id], { nick: m.v.nick }));
  }
  else return;
  if (!v) return fail(c, m, 'failed_precondition');
  const bb = board(name);
  if (!bb[id] && Object.keys(bb).length >= LIMITS.docsPerBoard) return fail(c, m, 'quota_exceeded');
  bb[id] = v;
  changed(name);
  reply(c, m, true);
}

/* ---------------- runs: a time and the ghost behind it, checked before they go up ---------------- */
const starts = new Map();   // 'uid|board' -> when that player's clock started on that board (server time)
function runStart(c, m) {
  if (typeof m.c !== 'string' || !BOARD_RE.test(m.c)) return;
  starts.delete(c.uid + '|' + m.c); starts.set(c.uid + '|' + m.c, Date.now());
  while (starts.size > 20000) starts.delete(starts.keys().next().value);
}
const fpCache = new Map();
async function fingerprintOf(gname, id) {
  const k = gname + ':' + id; if (fpCache.has(k)) return fpCache.get(k);
  const g = await ghostGet(gname, id), G = g ? decode(g) : null, fp = G ? fingerprint(G) : null;
  fpCache.set(k, fp); while (fpCache.size > 300) fpCache.delete(fpCache.keys().next().value);
  return fp;
}
async function runOp(c, m) {
  const name = m.c, id = c.uid, now = Date.now();
  if (c.lastRun && now - c.lastRun < 1500) return fail(c, m, 'resource_exhausted');   // checking a run takes work: one every 1.5 s at most
  c.lastRun = now;
  if (typeof name !== 'string' || !BOARD_RE.test(name)) return fail(c, m, 'not_found');
  if (!COURSES || !COURSES.boards || !COURSES.boards[name]) return fail(c, m, 'unavailable');
  const doc = checkDoc(m.v), g = checkGhost(m.g), gname = name.replace('scores', 'ghosts');
  if (!doc || !g) return fail(c, m, 'failed_precondition', 'shape');
  if (doc.v !== COURSES.cv || g.cv !== COURSES.cv || g.v !== 3) return fail(c, m, 'failed_precondition', 'version');
  const key = id + '|' + name, st = starts.get(key);
  if (!st || Date.now() - st < doc.time * 1000 - 1500) { log('run turned down', name, id.slice(0, 10), 'clock', doc.time, st ? Date.now() - st : 'no start'); return fail(c, m, 'failed_precondition', 'clock'); }
  const B = board(name), prev = B[id];
  if (prev && prev.v === COURSES.cv && prev.time <= doc.time) return reply(c, m, true, { kept: 1 });
  let res; try { res = verifyRun(COURSES.boards[name], doc, g); } catch (e) { res = { ok: false, why: 'error' }; log('verify error', e && e.message); }
  if (!res.ok) { log('run turned down', name, id.slice(0, 10), res.why, 'at sample', res.at, 'time', doc.time); return fail(c, m, 'failed_precondition', res.why); }
  const fp = fingerprint(res.G);
  const rivals = Object.entries(B).filter(([k, v]) => k !== id && v.v === COURSES.cv).sort((a, b) => a[1].time - b[1].time).slice(0, 5);
  for (const [k] of rivals) { let o = null; try { o = await fingerprintOf(gname, k); } catch (e) {} if (o && copied(fp, o)) { log('run turned down', name, id.slice(0, 10), 'copy of', k.slice(0, 10)); return fail(c, m, 'failed_precondition', 'copy'); } }
  const bb = board(name);
  if (!bb[id] && Object.keys(bb).length >= LIMITS.docsPerBoard) return fail(c, m, 'quota_exceeded');
  starts.delete(key);   // one start, one time
  bb[id] = doc; changed(name);
  ghostPut(gname, id, g); fpCache.set(gname + ':' + id, fp);
  reply(c, m, true);
}

/* ---------------- online results: both players' games have to report the same result ---------------- */
const mpPend = new Map(), mpPairs = new Map();
function mpOp(c, m) {
  const k = m.k, r = m.r, opp = m.opp, now = Date.now();
  if (typeof k !== 'string' || !MP_RE.test(k) || typeof r !== 'string' || !ROOM_RE.test(r) || r === 'lobby' || typeof opp !== 'string' || !UID_RE.test(opp) || opp === c.uid) return fail(c, m, 'invalid_argument');
  const seen = roomSeen.get(r);
  if (!seen || !seen.has(c.uid) || !seen.has(opp)) return fail(c, m, 'failed_precondition', 'room');   // you two really were in that match
  const s = Array.isArray(m.s) && m.s.length === 2 && m.s.every(v => Number.isInteger(v) && v >= 0 && v <= 9) ? m.s : null;
  const mine = { uid: c.uid, won: m.won ? 1 : 0, s, time: Number(m.time), nick: cleanNick(m.nick), at: now };
  for (const [kk, v] of mpPend) if (now - v.at > 120e3) mpPend.delete(kk);
  const key = k + '|' + r + '|' + [c.uid, opp].sort().join('|'), other = mpPend.get(key);
  if (!other || other.uid === c.uid) { mpPend.set(key, mine); while (mpPend.size > 5000) mpPend.delete(mpPend.keys().next().value); return reply(c, m, true, { wait: 1 }); }
  mpPend.delete(key);
  const since = now - Math.max(seen.get(c.uid), seen.get(opp)), at = new Date().toISOString(), B = board(k);
  if (k === 'arena') {
    const a = mine, b = other;
    if (!a.s || !b.s || a.won === b.won || a.s[0] !== b.s[1] || a.s[1] !== b.s[0] || (a.won ? a.s[0] <= a.s[1] : a.s[0] >= a.s[1])) { log('match turned down', r, 'results disagree'); return fail(c, m, 'failed_precondition', 'disagree'); }
    if (since < 20e3) { log('match turned down', r, 'too short'); return fail(c, m, 'failed_precondition', 'clock'); }
    const pk = [c.uid, opp].sort().join('|'), hist = (mpPairs.get(pk) || []).filter(t => now - t < 86400e3);
    if (hist.length >= 3) { mpPairs.set(pk, hist); return reply(c, m, true, { counted: 0 }); }   // the same two players: 3 matches a day count
    hist.push(now); mpPairs.set(pk, hist); while (mpPairs.size > 20000) mpPairs.delete(mpPairs.keys().next().value);
    const W = a.won ? a : b, L = a.won ? b : a;
    if (!B[W.uid] && Object.keys(B).length >= LIMITS.docsPerBoard) return fail(c, m, 'quota_exceeded');
    const wd = B[W.uid] || { w: 0, l: 0 }, ld = B[L.uid] || { w: 0, l: 0 };
    B[W.uid] = { w: (wd.w | 0) + 1, l: wd.l | 0, nick: W.nick || wd.nick || '', at, v: 1 };
    B[L.uid] = { w: ld.w | 0, l: (ld.l | 0) + 1, nick: L.nick || ld.nick || '', at, v: 1 };
    changed(k); return reply(c, m, true, { counted: 1 });
  }
  const t = Math.max(mine.time, other.time);   // the team's time: from whoever set off first
  if (!(mine.time > 0 && other.time > 0 && t >= 15 && t < 36000)) return fail(c, m, 'failed_precondition', 'shape');
  if (since < t * 1000 - 1500) { log('climb turned down', r, 'clock', t, since); return fail(c, m, 'failed_precondition', 'clock'); }
  const tt = Math.round(t * 100) / 100;
  for (const [p, q] of [[mine, other], [other, mine]]) {
    const d = B[p.uid]; if (d && d.v === 2 && d.time <= tt) continue;   // v2: times since the clock started on the first jump
    if (!d && Object.keys(B).length >= LIMITS.docsPerBoard) continue;
    B[p.uid] = { time: tt, nick: p.nick || (d && d.nick) || '', mate: q.nick || '', mid: q.uid, at, v: 2 };
  }
  changed(k); reply(c, m, true, { counted: 1 });
}

/* ---------------- messages ---------------- */
function handle(c, m, bytes) {
  switch (m.t) {
    case 'hello': {
      if (c.uid) return;
      let uid = typeof m.uid === 'string' && UID_RE.test(m.uid) && typeof m.tok === 'string' && m.tok === tokenFor(m.uid) ? m.uid : null;
      if (!uid) uid = newUid();
      c.uid = uid;
      c.owner = ownerTry(c.ip, m.key, m.otok);
      c.send(Object.assign({ t: 'welcome', uid, tok: tokenFor(uid), owner: c.owner, peer: c.peer }, c.owner ? { otok: ownerTok() } : {}));
      joinRoom(c, 'lobby', null);
      return;
    }
    case 'ping': c.send({ t: 'pong' }); return;
    case 'join': joinRoom(c, m.r, m.q); return;
    case 'leave': if (typeof m.r === 'string') leaveRoom(c, m.r); reply(c, m, true); return;
    case 'pres': if (typeof m.r === 'string') setPresence(c, m.r, m.p, bytes); return;
    case 'sub': case 'unsub': case 'get': case 'set': case 'update': case 'del': boardOp(c, m); return;
    case 'start': runStart(c, m); return;
    case 'mres': mpOp(c, m); return;
    case 'run': runOp(c, m).catch(e => { log('run error', e && e.message); fail(c, m, 'unavailable'); }); return;
    case 'names': {
      const ids = Array.isArray(m.ids) ? m.ids.slice(0, 100) : [], v = {};
      for (const id of ids) if (typeof id === 'string') { let n = ''; for (const b of Object.values(DATA.boards)) if (b[id] && b[id].nick) { n = b[id].nick; break; } v[id] = { name: n }; }
      reply(c, m, true, { v }); return;
    }
  }
}

/* game sites that may connect: ALLOWED_ORIGINS="*.poki-gdn.com,*.crazygames.com" lets their game pages use this server */
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const refusedOrigins = new Set();
function originAllowed(h) {
  return ALLOWED_ORIGINS.some(p => p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p);
}
/* ---------------- server ---------------- */
const server = http.createServer(serve);
server.on('upgrade', (req, sock) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  let pathname = ''; try { pathname = new URL(req.url, 'http://x').pathname; } catch (e) {}
  const key = req.headers['sec-websocket-key'];
  if (pathname !== '/ws' || !key || String(req.headers.upgrade).toLowerCase() !== 'websocket') { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
  { const o = req.headers.origin; let oh = null; try { oh = o ? new URL(o).host.toLowerCase() : null; } catch (e) { oh = '?'; }
    if (oh && oh !== String(req.headers.host || '').toLowerCase() && !originAllowed(oh)) {   // other websites can't use the game server from their pages
      if (!refusedOrigins.has(oh) && refusedOrigins.size < 50) { refusedOrigins.add(oh); log('refused a connection from ' + oh + ' (add it to ALLOWED_ORIGINS to let that site in)'); }
      sock.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; } }
  if ((perIp.get(ip) || 0) >= LIMITS.connsPerIp) { sock.end('HTTP/1.1 429 Too Many Requests\r\n\r\n'); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  perIp.set(ip, (perIp.get(ip) || 0) + 1);
  conns.add(new Conn(sock, ip));
});
setInterval(() => {   // drop connections that stopped answering
  for (const c of conns) { if (!c.alive) { c.cleanup(); c.sock.destroy(); continue; } c.alive = false; c.raw(frame(0x9, Buffer.alloc(0))); }
}, 25000);
loadData().then(() => server.listen(PORT, () => log('RAZE running on port ' + PORT + (OWNER_KEY ? ' (owner key set)' : ' (no OWNER_KEY set: owner vault is off)') + (REDIS ? ' · leaderboards in Upstash' : ' · leaderboards in ' + DATA_FILE))));
