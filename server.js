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
const MAX_MESSAGES_PER_SECOND = 40;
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

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_MESSAGE_BYTES });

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
        t: 'hello', id: me.id, room: code,
        players: [...r.values()].map((c) => ({ id: c.id, name: c.name, color: c.color, hat: c.hat, item: c.item })),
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
