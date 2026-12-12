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
const MAX_SIGNAL_BYTES = 8192;      // voice set-up messages are bigger than the rest
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- Web page ----------
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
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
const rooms = new Map();   // room code -> Map(id -> client)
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

const AREAS = new Set(['lobby', 'park', 'onlyup', 'zerog']);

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

  let me = null;         // { id, name, color, ws }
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
      const color = Number.isInteger(msg.color) && msg.color >= 0 && msg.color < 8 ? msg.color : 0;
      const hat = Number.isInteger(msg.hat) && msg.hat >= 0 && msg.hat < 16 ? msg.hat : 0;
      const item = Number.isInteger(msg.item) && msg.item >= 0 && msg.item < 16 ? msg.item : 0;
      me = { id: nextId++, name: cleanText(msg.name, 12, 'Gorilla'), color, hat, item, ws };
      room = r;
      roomCode = code;
      send(ws, {
        t: 'hello', id: me.id, room: code, scores,
        players: [...r.values()].map((c) => ({ id: c.id, name: c.name, color: c.color, hat: c.hat, item: c.item, voice: !!c.voice })),
      });
      r.set(me.id, me);
      broadcast(r, { t: 'join', id: me.id, name: me.name, color: me.color, hat: me.hat, item: me.item }, me.id);
      return;
    }

    if (!me) return;

    if (msg.t === 'p') {
      const h = vec3(msg.h), f = vec3(msg.f), l = vec3(msg.l), r = vec3(msg.r);
      if (!h || !f || !l || !r || !AREAS.has(msg.a)) return;
      const color = Number.isInteger(msg.c) && msg.c >= 0 && msg.c < 8 ? msg.c : me.color;
      me.color = color;
      const hat = Number.isInteger(msg.hat) && msg.hat >= 0 && msg.hat < 16 ? msg.hat : me.hat;
      me.hat = hat;
      const item = Number.isInteger(msg.item) && msg.item >= 0 && msg.item < 16 ? msg.item : me.item;
      me.item = item;
      const ar = msg.ar ? vec3(msg.ar) : null;
      broadcast(room, { t: 'p', id: me.id, a: msg.a, c: color, hat, item, h, f, l, r, ar: ar || undefined, tl: !!msg.tl, tr: !!msg.tr }, me.id);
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
    if (room.size === 0) rooms.delete(roomCode);
  });

  ws.on('error', () => {});
});

// Drop connections that stopped answering (a headset that went to sleep, say).
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 20000);

server.listen(PORT, () => console.log('Swing Park server listening on port ' + PORT));
