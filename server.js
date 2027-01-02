// Swing Park server: serves the game page and relays player poses between
// everyone in the same room. It keeps no data on disk.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PER_ROOM = 8;
const MAX_ROOMS = 200;
const MAX_MESSAGE_BYTES = 1024;
const MAX_MESSAGES_PER_SECOND = 100;
const MAX_SIGNAL_BYTES = 8192;      // voice set-up messages are bigger than the rest
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- App icons (see icons-data.js) ----------
let ICONS = {};
try { ICONS = require('./icons-data.js'); } catch (e) { console.log('No icons-data.js found; the app icons will not be served.'); }

// ---------- Web page ----------
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (url === '/manifest.webmanifest') {
    fs.readFile(path.join(PUBLIC_DIR, 'manifest.webmanifest'), (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
    return;
  }
  if (url.startsWith('/icons/') && Object.prototype.hasOwnProperty.call(ICONS, url.slice(7))) {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    res.end(ICONS[url.slice(7)]);
    return;
  }
  if (url === '/' || url === '/index.html') {
    fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Game page missing');
        return;
      }
      // Some phones swap normal spaces for look-alike non-breaking spaces when text is
      // copied and pasted. Browsers read those as errors, so turn them back into spaces.
      const page = data.toString('utf8').replace(/\u00a0/g, '\x20');
      res.writeHead(200, { 'Content-Type': 'text/html;\x20charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(page);
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

// ---------- Rooms ----------
const rooms = new Map();   // room code -> Map(id -> client)
let nextId = 1;

// Best times (shared by everyone). Saved to a file when possible, but a free host can wipe it.
const SCORES_FILE = path.join(__dirname, 'scores.json');
const scores = { onlyup: [], zerog: [] };
try {
  const saved = JSON.parse(fs.readFileSync(SCORES_FILE, 'utf8'));
  for (const k of Object.keys(scores)) {
    if (Array.isArray(saved[k])) {
      scores[k] = saved[k]
        .filter((e) => e && typeof e.n === 'string' && Number.isFinite(e.ms))
        .slice(0, 10)
        .map((e) => ({ n: e.n.slice(0, 12), ms: e.ms }));
    }
  }
} catch (e) { /* no saved times yet */ }

function saveScores() {
  try { fs.writeFileSync(SCORES_FILE, JSON.stringify(scores)); } catch (e) { /* the disk may be read-only */ }
}

function addScore(mode, name, ms) {
  const list = scores[mode];
  const i = list.findIndex((e) => e.n.toLowerCase() === name.toLowerCase());
  if (i >= 0) {
    if (ms >= list[i].ms) return false;
    list.splice(i, 1);
  }
  list.push({ n: name, ms });
  list.sort((a, b) => a.ms - b.ms);
  if (list.length > 10) list.length = 10;
  return list.some((e) => e.n === name && e.ms === ms);
}

const AREAS = new Set(['lobby', 'park', 'onlyup', 'zerog', 'duel', 'snow', 'pvp', 'store', 'mod', 'mall', 'onlyup2']);
const FIGHT = new Set(['duel', 'snow']);   // arenas with a match: normal PVP and the Snowball Fight

// ---------- Duel matches ----------
// Everyone standing in an arena joins that arena's queue. The first two fight; the winner
// stays on for the next match and the loser goes to the back of the line.
// Normal PVP ('duel') and the Snowball Fight ('snow') each keep their own match.
const DUEL_HP = 10;
const DUEL_RESTART_MS = 6000;
const DUEL_HIT_GAP_MS = { duel: 350, snow: 200 };
const DUEL_REACH = { duel: 4, snow: 40 };

function duelOf(room, key) {
  if (!room.duels) room.duels = {};
  if (!room.duels[key]) room.duels[key] = { st: 'wait', a: 0, b: 0, ha: DUEL_HP, hb: DUEL_HP, w: 0, queue: [], timer: null };
  return room.duels[key];
}

function duelSend(room, key, ev, by, v) {
  const d = duelOf(room, key);
  const waiting = d.queue.filter((id) => id !== d.a && id !== d.b).length;
  broadcast(room, { t: 'duel', m: key, st: d.st, a: d.a, b: d.b, ha: d.ha, hb: d.hb, w: d.w, q: waiting, ev: ev || '', by: by || 0, v: v || 0 });
}

function duelTryStart(room, key) {
  const d = duelOf(room, key);
  if (d.st !== 'wait' || d.queue.length < 2) return false;
  d.a = d.queue[0];
  d.b = d.queue[1];
  d.ha = DUEL_HP;
  d.hb = DUEL_HP;
  d.w = 0;
  d.st = 'fight';
  duelSend(room, key, 'start');
  return true;
}

function duelReset(room, key) {
  const d = duelOf(room, key);
  clearTimeout(d.timer);
  d.timer = null;
  d.st = 'wait';
  d.a = 0; d.b = 0; d.w = 0;
  d.ha = DUEL_HP; d.hb = DUEL_HP;
  if (!duelTryStart(room, key)) duelSend(room, key, 'wait');
}

function duelFinish(room, key, winner) {
  const d = duelOf(room, key);
  const loser = winner === d.a ? d.b : d.a;
  const inArena = (id) => { const c = room.get(id); return !!c && c.area === key; };
  d.st = 'over';
  d.w = winner;
  d.queue = d.queue.filter((id) => id !== winner && id !== loser);
  if (inArena(winner)) d.queue.unshift(winner);
  if (inArena(loser)) d.queue.push(loser);
  duelSend(room, key, 'end');
  clearTimeout(d.timer);
  d.timer = setTimeout(() => { if (room.size > 0) duelReset(room, key); }, DUEL_RESTART_MS);
  if (d.timer.unref) d.timer.unref();
}

function duelChangedIn(room, key, id) {
  const d = duelOf(room, key);
  const c = room.get(id);
  const inside = !!c && c.area === key;
  const at = d.queue.indexOf(id);
  if (inside && at < 0) d.queue.push(id);
  if (!inside && at >= 0) d.queue.splice(at, 1);
  if (d.st === 'fight' && !inside && (id === d.a || id === d.b)) {
    const other = id === d.a ? d.b : d.a;
    const oc = room.get(other);
    if (oc && oc.area === key) duelFinish(room, key, other);
    else duelReset(room, key);
    return;
  }
  if (d.st === 'wait') {
    if (!duelTryStart(room, key)) duelSend(room, key, 'wait');
    return;
  }
  duelSend(room, key, '');
}

// Call after someone enters or leaves an arena (or disconnects).
function duelChanged(room, id) {
  for (const key of FIGHT) duelChangedIn(room, key, id);
}


function cleanText(v, max, fallback) {
  const t = String(v == null ? '' : v).replace(/[^\p{L}\p{N}\x20_-]/gu, '').trim().slice(0, max);
  return t || fallback;
}

function vec3(v) {
  if (!Array.isArray(v) || v.length !== 3) return null;
  const out = [];
  for (const n of v) {
    if (typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > 1000) return null;
    out.push(Math.round(n * 1000) / 1000);
  }
  return out;
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

// Bunkey 2.0 hands: controller turns (4 numbers each) and finger curls (packed digits).
function handExtras(msg) {
  const quat = (a) => Array.isArray(a) && a.length === 4 && a.every((n) => typeof n === 'number' && isFinite(n)) ? a.map((n) => Math.max(-1, Math.min(1, n))) : null;
  const lq = quat(msg.lq), rq = quat(msg.rq);
  if (!lq || !rq) return {};
  const pk = (n) => (Number.isInteger(n) && n >= 0 && n <= 999 ? n : 0);
  return { lq, rq, fl: pk(msg.fl), fr: pk(msg.fr) };
}

function broadcast(room, obj, exceptId) {
  const text = JSON.stringify(obj);
  for (const [id, c] of room) {
    if (id !== exceptId && c.ws.readyState === 1) c.ws.send(text);
  }
}

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_SIGNAL_BYTES });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  let me = null;         // { id, name, color, ws }
  let room = null;
  let roomCode = null;
  let windowStart = Date.now();
  let windowCount = 0;

  ws.on('message', (raw) => {
    const now = Date.now();
    if (now - windowStart > 1000) { windowStart = now; windowCount = 0; }
    if (++windowCount > MAX_MESSAGES_PER_SECOND) return;

    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t !== 'sig' && raw.length > MAX_MESSAGE_BYTES) { ws.close(); return; }

    if (msg.t === 'join' && !me) {
      const code = cleanText(msg.room, 20, 'friends').toLowerCase().replace(/\x20/g, '-');
      let r = rooms.get(code);
      if (!r) {
        if (rooms.size >= MAX_ROOMS) { send(ws, { t: 'full', why: 'server' }); ws.close(); return; }
        r = new Map();
        rooms.set(code, r);
      }
      if (r.size >= MAX_PER_ROOM) { send(ws, { t: 'full', why: 'room' }); ws.close(); return; }
      const color = Number.isInteger(msg.color) && msg.color >= 0 && msg.color < 64 ? msg.color : 0;
      const hat = Number.isInteger(msg.hat) && msg.hat >= 0 && msg.hat < 32 ? msg.hat : 0;
      const face = Number.isInteger(msg.face) && msg.face >= 0 && msg.face < 32 ? msg.face : 0;
      const shirt = Number.isInteger(msg.shirt) && msg.shirt >= 0 && msg.shirt < 32 ? msg.shirt : 0;
      const item = Number.isInteger(msg.item) && msg.item >= 0 && msg.item < 32 ? msg.item : 0;
      me = { id: nextId++, name: cleanText(msg.name, 12, 'Gorilla'), color, hat, face, shirt, item, ws, area: 'lobby', lastP: now, pos: null, mon: 0 };
      room = r;
      roomCode = code;
      send(ws, {
        t: 'hello', id: me.id, room: code, scores,
        players: [...r.values()].map((c) => ({ id: c.id, name: c.name, color: c.color, hat: c.hat, face: c.face, shirt: c.shirt, item: c.item, voice: !!c.voice })),
      });
      r.set(me.id, me);
      broadcast(r, { t: 'join', id: me.id, name: me.name, color: me.color, hat: me.hat, face: me.face, shirt: me.shirt, item: me.item }, me.id);
      return;
    }

    if (!me) return;

    if (msg.t === 'p') {
      const h = vec3(msg.h), f = vec3(msg.f), l = vec3(msg.l), r = vec3(msg.r);
      if (!h || !f || !l || !r || !AREAS.has(msg.a)) return;
      const color = Number.isInteger(msg.c) && msg.c >= 0 && msg.c < 64 ? msg.c : me.color;
      me.color = color;
      const hat = Number.isInteger(msg.hat) && msg.hat >= 0 && msg.hat < 32 ? msg.hat : me.hat;
      me.hat = hat;
      const fc = Number.isInteger(msg.fc) && msg.fc >= 0 && msg.fc < 32 ? msg.fc : me.face;
      me.face = fc;
      const sh = Number.isInteger(msg.sh) && msg.sh >= 0 && msg.sh < 32 ? msg.sh : me.shirt;
      me.shirt = sh;
      const item = Number.isInteger(msg.item) && msg.item >= 0 && msg.item < 32 ? msg.item : me.item;
      me.item = item;
      const ar = msg.ar ? vec3(msg.ar) : null;
      const wasArea = me.area;
      me.area = msg.a;
      me.pos = h;
      me.lastP = now;
      const tt = Number.isInteger(msg.tt) && msg.tt >= 0 && msg.tt < 4 ? msg.tt : 0;
      const mn = msg.mn ? 1 : 0;
      me.mon = mn;
      if (wasArea !== msg.a && (FIGHT.has(wasArea) || FIGHT.has(msg.a))) duelChanged(room, me.id);
      broadcast(room, { t: 'p', id: me.id, a: msg.a, c: color, hat, fc, sh, item, h, f, l, r, ar: ar || undefined, tl: !!msg.tl, tr: !!msg.tr, tt, mn, lz: msg.lz ? 1 : 0, ch: msg.ch === 1 ? 1 : 0, ...handExtras(msg) }, me.id);
      return;
    }

    // Laser eyes: a moderator's beam hit this player, who resets their own look.
    if (msg.t === 'laser') {
      if (now - (me.lastLaser || 0) < 400) return;
      me.lastLaser = now;
      const target = room.get(msg.to);
      if (!target || target === me) return;
      send(target.ws, { t: 'laser', by: me.id });
      return;
    }

    // A monster picks a player up (or lets go). Only the player being held hears about it.
    if (msg.t === 'grab') {
      if (msg.on && (!me.mon || FIGHT.has(me.area))) return;
      const victim = room.get(msg.v);
      if (!victim || victim === me || victim.area !== me.area || FIGHT.has(victim.area)) return;
      const v = Array.isArray(msg.vel) && msg.vel.length === 3 && msg.vel.every((n) => typeof n === 'number' && Number.isFinite(n))
        ? msg.vel.map((n) => Math.max(-15, Math.min(15, n))) : [0, 0, 0];
      send(victim.ws, { t: 'grab', by: me.id, on: msg.on ? 1 : 0, hd: msg.hd ? 1 : 0, vel: v });
      return;
    }

    // The Money Menu (moderator room): 10 Kiwi Coins to one player, or 5 to everyone else in the room.
    if (msg.t === 'gift') {
      if (me.area !== 'mod') return;
      if (now - (me.lastGift || 0) < 400) return;
      me.lastGift = now;
      if (msg.to) {
        const target = room.get(msg.to);
        if (!target || target === me) return;
        send(target.ws, { t: 'gift', by: me.id, n: 10 });
      } else {
        for (const c of room.values()) if (c !== me) send(c.ws, { t: 'gift', by: me.id, n: 5 });
      }
      return;
    }

    if (msg.t === 'slam') {                    // the Kiwi Hammer: knocks another player back
      if (me.item !== 4 || FIGHT.has(me.area)) return;
      if (now - (me.lastSlam || 0) < 450) return;
      const victim = room.get(msg.v);
      if (!victim || victim === me || victim.area !== me.area) return;
      const dx = Number(msg.dx), dz = Number(msg.dz);
      if (!Number.isFinite(dx) || !Number.isFinite(dz)) return;
      const len = Math.hypot(dx, dz) || 1;
      me.lastSlam = now;
      send(victim.ws, { t: 'slam', by: me.id, k: [dx / len * 24, 5, dz / len * 24] });
      return;
    }

    if (msg.t === 'rename') {
      if (now - (me.lastRename || 0) < 1500) return;
      me.lastRename = now;
      me.name = cleanText(msg.name, 12, me.name);
      broadcast(room, { t: 'name', id: me.id, name: me.name }, me.id);
      return;
    }

    if (msg.t === 'voice') {
      me.voice = !!msg.on;
      broadcast(room, { t: 'voice', id: me.id, on: me.voice }, me.id);
      return;
    }

    if (msg.t === 'sig') {
      const target = room.get(msg.to);
      const d = msg.d;
      if (!target || target === me || !d || typeof d !== 'object') return;
      const okSdp = d.sdp && (d.sdp.type === 'offer' || d.sdp.type === 'answer') && typeof d.sdp.sdp === 'string' && d.sdp.sdp.length < 6000;
      const okIce = d.ice && typeof d.ice === 'object' && typeof d.ice.candidate === 'string' && d.ice.candidate.length < 600;
      if (!okSdp && !okIce) return;
      send(target.ws, { t: 'sig', from: me.id, d: okSdp ? { sdp: { type: d.sdp.type, sdp: d.sdp.sdp } } : { ice: { candidate: d.ice.candidate, sdpMid: d.ice.sdpMid, sdpMLineIndex: d.ice.sdpMLineIndex, usernameFragment: d.ice.usernameFragment } } });
      return;
    }

    if (msg.t === 'time') {
      const mode = msg.mode;
      const ms = msg.ms;
      if ((mode !== 'onlyup' && mode !== 'zerog') || !Number.isInteger(ms) || ms < 8000 || ms > 3600000) return;
      if (me.lastTime && now - me.lastTime < 5000) return;
      me.lastTime = now;
      if (addScore(mode, me.name, ms)) {
        saveScores();
        const text = JSON.stringify({ t: 'scores', scores });
        for (const c of wss.clients) if (c.readyState === 1) c.send(text);
      }
      return;
    }

    if (msg.t === 'hit') {
      const key = me.area;
      if (!FIGHT.has(key)) return;
      const d = room.duels && room.duels[key];
      if (!d || d.st !== 'fight') return;
      if (me.id !== d.a && me.id !== d.b) return;
      const vid = me.id === d.a ? d.b : d.a;
      if (msg.v !== vid) return;
      if (me.lastHit && now - me.lastHit < DUEL_HIT_GAP_MS[key]) return;
      const victim = room.get(vid);
      if (!victim || victim.area !== key) return;
      if (me.pos && victim.pos) {
        const dx = me.pos[0] - victim.pos[0], dy = me.pos[1] - victim.pos[1], dz = me.pos[2] - victim.pos[2];
        if (Math.sqrt(dx * dx + dy * dy + dz * dz) > DUEL_REACH[key]) return;
      }
      me.lastHit = now;
      let left;
      if (vid === d.a) left = --d.ha; else left = --d.hb;
      duelSend(room, key, 'hit', me.id, vid);
      if (left <= 0) duelFinish(room, key, me.id);
      return;
    }

    if (msg.t === 'shot') {
      const o = vec3(msg.o), d = vec3(msg.d);
      if (!o || !d || !AREAS.has(msg.a)) return;
      broadcast(room, { t: 'shot', id: me.id, a: msg.a, o, d }, me.id);
    }
  });

  ws.on('close', () => {
    if (!me || !room) return;
    room.delete(me.id);
    broadcast(room, { t: 'leave', id: me.id }, me.id);
    if (room.duels) duelChanged(room, me.id);
    if (room.size === 0) {
      if (room.duels) for (const k of Object.keys(room.duels)) clearTimeout(room.duels[k].timer);
      rooms.delete(roomCode);
    }
  });

  ws.on('error', () => {});
});

// A fighter who stopped sending poses (headset asleep) is treated as having left the arena.
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    for (const c of room.values()) {
      if (FIGHT.has(c.area) && now - c.lastP > 10000) {
        c.area = 'away';
        duelChanged(room, c.id);
      }
    }
  }
}, 3000);

// Drop connections that stopped answering (a headset that went to sleep, say).
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 20000);

server.listen(PORT, () => console.log('Swing Park server listening on port ' + PORT));
