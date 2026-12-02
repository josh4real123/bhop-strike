'use strict';
/*
  Checks a race run before its time goes on a leaderboard.
  Every time arrives with its ghost: the run's path, sampled 20 times a second. The server replays that
  path against the course (courses.json, exported from the game) and turns the time down if the path
  couldn't have come from the real game:
    - the ghost's length has to match the time, and it has to start on the start pad and end in the portal
    - nobody moves faster than the game allows or jumps further than one sample without it being a respawn
    - respawns land on a checkpoint you'd already reached (or a teleport gate's exit)
    - the path never goes through walls, through lasers, or below the kill floor
    - falls follow the course's gravity, and there are no mid-air jumps with nothing to jump off
    - it isn't a copy of somebody else's ghost (even a sped-up one)
  The wall clock is checked in server.js (a 60-second run takes at least 60 real seconds).
*/
const zlib = require('zlib');

const U = 0.0254, HZ = 20, CUT = 4, AIR = 2, DUCK = 1;
/* Ghosts (format 3) are sampled on the game's own physics clock, exactly every 1/20 s from the moment the
   clock starts (the first jump), so the path can be held to the game's physics closely. The flag byte also
   carries the keys held (8 W, 16 A, 32 S, 64 D, 128 jump) for replays; nothing here reads them. */
const T = {
  carry: 400,             // u/s a moving platform or belt can add on top of the game's speed cap
  stepUp: 0.95,           // instant rise from a step, a ledge grab and a crouch-tuck together (m)
  spawnR: 1.3, spawnY: 0.6, teleR: 3, teleY: 2.2,
  solidPad: 0.12,         // how far inside a wall a point has to be before it counts (the body is 0.41 m wide)
  gravWin: 8, gravStep: 4, gravRms: 0.012, gravLo: 0.9, gravHi: 1.1, gravBad: 2,
  kick: 0.2, kickBad: 2,  // a sudden upward push in mid-air (m per sample, about 4 m/s) with nothing around to cause it
  zoneM: 1.5, wallM: 1.1,
  copyPts: 200, copyPos: 0.15, copyYaw: 0.3   // mean distance (m) and aim difference (rad) along the whole path
};

function decode(g) {
  if (!g || typeof g.d !== 'string') return null;
  const n = g.n; if (!Number.isInteger(n) || n < 2 || n > HZ * 60 * 30) return null;
  let raw;
  try { raw = Buffer.from(g.d, 'base64'); if (g.c) raw = zlib.inflateRawSync(raw, { maxOutputLength: n * 10 + 64 }); } catch (e) { return null; }
  if (raw.length < n * 10) return null;
  const X = new Float64Array(n), Y = new Float64Array(n), Z = new Float64Array(n), YW = new Float64Array(n), FL = new Uint8Array(n);
  let o = 0;
  for (const A of [X, Y, Z]) { let s = 0; for (let i = 0; i < n; i++) { s += raw.readInt16LE(o); A[i] = s / 100; o += 2; } }
  for (let i = 0; i < n; i++) { YW[i] = raw.readUInt16LE(o) / 65535 * Math.PI * 2; o += 2; }
  o += n;   // pitch
  for (let i = 0; i < n; i++) { FL[i] = raw[o]; o++; }
  return { n, X, Y, Z, YW, FL };
}

const inBox = (b, x, y, z, m) => x > b[0] + m && x < b[3] - m && y > b[1] + m && y < b[4] - m && z > b[2] + m && z < b[5] - m;
const nearBox = (b, x, y, z, m) => x > b[0] - m && x < b[3] + m && y > b[1] - m && y < b[4] + m && z > b[2] - m && z < b[5] + m;
function segDist3(p, a, b) {
  const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], l2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  let t = l2 ? ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1] + (p[2] - a[2]) * d[2]) / l2 : 0; t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - a[0] - d[0] * t, p[1] - a[1] - d[1] * t, p[2] - a[2] - d[2] * t);
}
/* places where the game itself moves you in ways plain running and falling can't explain */
function nearMech(C, x, y, z) {
  const m = T.zoneM;
  for (const b of C.dyn) if (nearBox(b, x, y, z, m)) return true;
  for (const b of C.kick) if (nearBox(b, x, y, z, m)) return true;
  for (const b of C.winds) if (nearBox(b, x, y, z, m)) return true;
  for (const d of C.drafts) if (Math.hypot(x - d[0], z - d[1]) < d[2] + m && y > d[3] - 1.5 && y < d[4] + 3) return true;
  for (const s of C.zips) if (segDist3([x, y + 1.8, z], [s[0], s[1], s[2]], [s[3], s[4], s[5]]) < 2.5) return true;
  for (const t of C.teles) if (Math.hypot(x - t[0], z - t[2]) < T.teleR + 1 && Math.abs(y - t[1]) < T.teleY + 1) return true;
  return false;
}
/* a floor right under your feet around sample i: a bunnyhop touches the ground between two samples, so the ghost never shows it */
function nearFloor(C, X, Y, Z, i) {
  for (let k = Math.max(0, i - 2); k <= Math.min(X.length - 1, i + 1); k++) {
    const h = k ? Math.hypot(X[k] - X[k - 1], Z[k] - Z[k - 1]) : 0, m = 0.41 + h * 0.5 + 0.1, x = X[k], y = Y[k], z = Z[k];
    for (const b of C.solids) if (x > b[0] - m && x < b[3] + m && z > b[2] - m && z < b[5] + m && y > b[4] - 0.15 && y < b[4] + 1.2) return true;
    for (const b of C.dyn) if (x > b[0] - m && x < b[3] + m && z > b[2] - m && z < b[5] + m && y > b[1] - 0.15 && y < b[4] + 1.2) return true;
  }
  return false;
}
const nearWall = (C, x, y, z) => { for (const b of C.solids) if (nearBox(b, x, y + 0.9, z, T.wallM)) { if (x > b[0] && x < b[3] && z > b[2] && z < b[5] && y + 0.9 > b[4] + T.wallM) continue; return true; } return false; };

function fit2(Y, i0, w) {   // least squares y = a t² + b t + c over w samples, t in seconds
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, y0 = 0, y1 = 0, y2 = 0;
  for (let k = 0; k < w; k++) { const t = k / HZ, y = Y[i0 + k], t2 = t * t; s0++; s1 += t; s2 += t2; s3 += t2 * t; s4 += t2 * t2; y0 += y; y1 += y * t; y2 += y * t2; }
  const M = [[s4, s3, s2, y2], [s3, s2, s1, y1], [s2, s1, s0, y0]];
  for (let c = 0; c < 3; c++) { let p = c; for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r; [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < 3; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k < 4; k++) M[r][k] -= f * M[c][k]; } }
  const a = M[0][3] / M[0][0], b = M[1][3] / M[1][1], c = M[2][3] / M[2][2];
  let ss = 0; for (let k = 0; k < w; k++) { const t = k / HZ, e = Y[i0 + k] - (a * t * t + b * t + c); ss += e * e; }
  return { acc: 2 * a, rms: Math.sqrt(ss / w) };
}

/* the path, resampled every 1/200th of its length: two runs that trace the same line with the same aim are one run copied */
function fingerprint(G) {
  const n = G.n, D = new Float64Array(n);
  for (let i = 1; i < n; i++) D[i] = D[i - 1] + (G.FL[i] & CUT ? 0 : Math.hypot(G.X[i] - G.X[i - 1], G.Y[i] - G.Y[i - 1], G.Z[i] - G.Z[i - 1]));
  const L = D[n - 1], N = T.copyPts, out = { L, X: [], Y: [], Z: [], W: [] };
  if (!(L > 1)) return out;
  let j = 0;
  for (let k = 0; k < N; k++) {
    const d = L * k / (N - 1); while (j < n - 2 && D[j + 1] < d) j++;
    const u = D[j + 1] > D[j] ? Math.min(1, Math.max(0, (d - D[j]) / (D[j + 1] - D[j]))) : 0;
    out.X.push(G.X[j] + (G.X[j + 1] - G.X[j]) * u); out.Y.push(G.Y[j] + (G.Y[j + 1] - G.Y[j]) * u); out.Z.push(G.Z[j] + (G.Z[j + 1] - G.Z[j]) * u); out.W.push(u < 0.5 ? G.YW[j] : G.YW[j + 1]);
  }
  return out;
}
function copied(a, b) {
  if (!a.X.length || !b.X.length || Math.abs(a.L - b.L) > 0.15 * Math.max(a.L, b.L)) return false;
  let dp = 0, dw = 0;
  for (let k = 0; k < a.X.length; k++) {
    dp += Math.hypot(a.X[k] - b.X[k], a.Y[k] - b.Y[k], a.Z[k] - b.Z[k]);
    const w = Math.abs(((a.W[k] - b.W[k]) % (Math.PI * 2) + Math.PI * 3) % (Math.PI * 2) - Math.PI); dw += w;
  }
  return dp / a.X.length < T.copyPos && dw / a.X.length < T.copyYaw;
}

/* C: the course, doc: { time }, g: the ghost as uploaded. Returns { ok: true, G } or { ok: false, why, at } */
function verifyRun(C, doc, g, opt) {
  const no = (why, at) => ({ ok: false, why, at }), part = !!(opt && opt.partial);   // partial: a piece of a run (tests only)
  if (!C) return no('course');
  if (Number(g.hz) !== HZ) return no('rate');
  if (String(g.lv) !== String(C.lv)) return no('level');
  const t = Number(g.t), time = Number(doc.time);
  if (!(t > 0) || !(Math.abs(t - time) <= 0.02)) return no('time');
  const G = decode(g); if (!G) return no('decode');
  const n = G.n, X = G.X, Y = G.Y, Z = G.Z, FL = G.FL, k0 = Math.floor(t * HZ);
  if (!part && (n < k0 - 3 || n > k0 + 4)) return no('samples');
  const grav = C.grav * U, vmax = (C.maxVel + T.carry) * U, stepMax = vmax / HZ + 0.1;
  const riseMax = C.maxUp * U / HZ + T.stepUp;

  // start: the clock starts on your first jump, or as you step off the front of the start pad, so the first sample is on or just past the pad
  const c0 = C.cps[0];
  if (!part && !(Z[0] < c0.r[3] + 0.5 && Z[0] > -8 && X[0] > c0.r[0] - 2 && X[0] < c0.r[2] + 2 && Y[0] > c0.top - 3 && Y[0] < c0.top + 4)) return no('start', 0);
  // finish: the last sample is taken as you go through the portal
  const p = C.portal, e = n - 1;
  if (!part && !(Math.abs(X[e] - p[0]) < 3 && Math.abs(Z[e] - p[2]) < 3 && Y[e] > C.finishTop - 1.5 && Y[e] < C.finishTop + 3.6)) return no('finish', e);

  const loose = new Set(part ? C.cps.map(c => c.i) : [0]); let strict = part ? opt.cp || 0 : 0;
  const atSpawn = (x, y, z) => {
    for (const k of loose) { const c = C.cps[k]; if (Math.hypot(x - c.x, z - c.z) < T.spawnR && Math.abs(y - c.y) < T.spawnY) return true; }
    for (const q of C.teles) if (Math.hypot(x - q[0], z - q[2]) < T.teleR && Math.abs(y - q[1]) < T.teleY) return true;
    return false;
  };
  const spawn = new Uint8Array(n), mech = new Uint8Array(n);
  let win = 0, winD = 0;
  for (let i = 0; i < n; i++) {
    const x = X[i], y = Y[i], z = Z[i];
    for (let k = 1; k < C.cps.length; k++) {
      const c = C.cps[k], r = c.r;
      if (x > r[0] - 1 && x < r[2] + 1 && z > r[1] - 1 && z < r[3] + 1 && Math.abs(y - c.top) < 1.5) loose.add(k);
      if (k > strict && x > r[0] && x < r[2] && z > r[1] && z < r[3] && Math.abs(y - c.top) < 0.08) strict = k;
    }
    mech[i] = nearMech(C, x, y, z) ? 1 : 0;
    if (i) {
      const h = Math.hypot(x - X[i - 1], z - Z[i - 1]), dy = y - Y[i - 1];
      const jump = (FL[i] & CUT) || h > stepMax || dy > riseMax || h > 4.5;
      if (jump) { if (atSpawn(x, y, z)) spawn[i] = 1; else return no(dy > riseMax ? 'rise' : 'teleport', i); }
      else if (atSpawn(x, y, z) && (h > 1 || Math.abs(dy) > 0.5)) spawn[i] = 1;   // a respawn close to where you fell
      if (!spawn[i]) { winD += h; win++; } else { winD = 0; win = 0; }
      if (win >= HZ && winD > vmax * 1.02) return no('speed', i);
      if (win >= HZ) { win = 0; winD = 0; }
    }
    // things the real game would never let a body do
    if (y < C.killY - 0.2 || (y < C.cps[strict].y - 12.6 && !(C.safe || []).some(b => x > b[0] - 0.1 && x < b[3] + 0.1 && y > b[1] - 0.2 && z > b[2] - 0.1 && z < b[5] + 0.1))) return no('floor', i);
    if (!spawn[i]) {
      for (const b of C.solids) if (inBox(b, x, y + 0.35, z, T.solidPad) || inBox(b, x, y + 0.95, z, T.solidPad)) return no('wall', i);
      for (const b of C.kills) if (inBox(b, x, y + 0.6, z, 0.05)) return no('laser', i);
    }
  }

  // gravity: clean stretches of free fall have to fall at the course's gravity
  let bad = 0;
  for (let s = 1; s + T.gravWin <= n - 1; s += T.gravStep) {   // (the last sample is the portal moment, off the 1/20 s grid)
    let clean = true;
    for (let k = s; k < s + T.gravWin && clean; k++) if (!(FL[k] & AIR) || (FL[k] & CUT) || spawn[k] || mech[k] || (k > 0 && !(FL[k - 1] & AIR))) clean = false;
    if (!clean) continue;
    const f = fit2(Y, s, T.gravWin);
    if (opt && opt.dbg) opt.dbg.grav.push([s, +(f.acc / grav).toFixed(3), +f.rms.toFixed(4)]);
    if (f.rms > T.gravRms) continue;   // something pushed you mid-window: not plain free fall
    if (f.acc > -T.gravLo * grav || f.acc < -T.gravHi * grav) { bad++; if (bad >= T.gravBad) return no('gravity', s); s += T.gravWin - T.gravStep; }
  }
  // mid-air jumps: a sharp upward push with no floor, wall, crouch or launcher anywhere near
  let kicks = 0;
  for (let i = 4; i + 2 < n - 1; i++) {
    let ok = true;
    for (let k = i - 4; k <= i + 2 && ok; k++) if (!(FL[k] & AIR) || (FL[k] & CUT) || spawn[k] || mech[k] || ((FL[k] ^ FL[i]) & DUCK)) ok = false;
    if (!ok) continue;
    const kick = (Y[i + 2] - Y[i]) / 2 - (Y[i] - Y[i - 2]) / 2;
    if (opt && opt.dbg && kick > 0.12) opt.dbg.kick.push([i, +kick.toFixed(3), nearWall(C, X[i], Y[i], Z[i]) ? 1 : nearFloor(C, X, Y, Z, i) ? 2 : 0]);
    if (kick > T.kick && !nearWall(C, X[i], Y[i], Z[i]) && !nearFloor(C, X, Y, Z, i)) { kicks++; if (kicks >= T.kickBad) return no('airjump', i); i += 3; }
  }
  return { ok: true, G };
}

module.exports = { decode, verifyRun, fingerprint, copied, T, HZ };
