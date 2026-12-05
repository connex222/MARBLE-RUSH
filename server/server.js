/* ==========================================================================
   MARBLE RUSH — relay server (Section 7.3)
   Serves the two game pages and relays messages between the TV and phones.
   The TV runs the race; this server never needs to know the rules.
   ========================================================================== */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { clientIp, isLocalAddress, makeBudget, safeSend } = require('./abuse');

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, '..', 'public');
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O
const ROOM_IDLE_MS = 30 * 60 * 1000;
let shuttingDown = false;

// Abuse limits. Home-network and loopback addresses are exempt from the per-address ones.
const LIMITS = { MAX_ROOMS: 500, MAX_ROOMS_PER_IP: 3, MAX_CONN_PER_IP: 20, MAX_PLAYERS_PER_ROOM: 16, BAD_LOOKUPS_PER_MIN: 30, MAX_BUFFERED_BYTES: 1024 * 1024 };
const badLookups = makeBudget(LIMITS.BAD_LOOKUPS_PER_MIN);
const connCount = new Map();
function sameSecret(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
// Names lose control characters and invisible format characters (right-to-left overrides,
// zero-width spaces), keeping a zero-width joiner inside an emoji.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu;
function cleanName(raw) {
  const name = String(raw || '').slice(0, 64).replace(HIDDEN, (ch, i, all) =>
    ch === '\u200d' && /\p{Extended_Pictographic}\uFE0F?$/u.test(all.slice(Math.max(0, i - 3), i)) && /^\p{Extended_Pictographic}/u.test(all.slice(i + 1, i + 3)) ? ch : '');
  return Array.from(name.trim()).slice(0, 16).join('') || 'Racer';
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
  '.webp': 'image/webp', '.png': 'image/png', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.wav': 'audio/wav', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

function sendFile(res, file, cache) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': cache ? 'public, max-age=86400' : 'no-cache',
    });
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  });
}

function badRequest(res) {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('Bad request');
}
const server = http.createServer((req, res) => {
  try { handleHttp(req, res); } catch (e) { badRequest(res); }
});
function handleHttp(req, res) {
  // A malformed address (for example //[ or a stray %) used to stop the whole server.
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (e) { return badRequest(res); }
  if (p.includes('\0')) return badRequest(res);
  if (p === '/' || p === '/tv' || p === '/tv.html') return sendFile(res, path.join(PUB, 'tv.html'));
  if (p === '/play' || p === '/play.html' || p === '/join') return sendFile(res, path.join(PUB, 'play.html'));
  if (p === '/collection-fullscreen.js') return sendFile(res, path.join(PUB, 'collection-fullscreen.js'));
  if (p === '/health') {
    res.writeHead(shuttingDown ? 503 : 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: !shuttingDown, rooms: rooms.size, uptime: Math.floor(process.uptime()) }));
    return;
  }
  if (p.startsWith('/assets/')) {
    const file = path.normalize(path.join(PUB, p));
    if (!file.startsWith(path.join(PUB, 'assets'))) { res.writeHead(403); res.end(); return; }
    return sendFile(res, file, !p.endsWith('manifest.json'));
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found');
}

/* ---------- rooms ---------- */
const rooms = new Map(); // code → { host, hostKey, creatorIp, players: Map(pid → ws), last }
function newCode() {
  for (let n = 0; n < 50; n++) {
    let c = '';
    for (let i = 0; i < 4; i++) c += LETTERS[Math.floor(Math.random() * LETTERS.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}
// Returns a reason the address may not open another room, or null.
function roomRefusal(ip, local) {
  if (rooms.size >= LIMITS.MAX_ROOMS) return 'full';
  if (local) return null;
  let mine = 0;
  for (const r of rooms.values()) if (r.creatorIp === ip) mine++;
  return mine >= LIMITS.MAX_ROOMS_PER_IP ? 'toomany' : null;
}
function out(ws, m) { if (ws && ws.readyState === 1) safeSend(ws, JSON.stringify(m), LIMITS.MAX_BUFFERED_BYTES); }
function removePlayer(ws, notify) {
  const room = ws.room && rooms.get(ws.room);
  if (!room || ws.role !== 'player' || room.players.get(ws.pid) !== ws) return;
  room.players.delete(ws.pid);
  if (notify) out(room.host, { t: 'leave', pid: ws.pid });
}

const wss = new WebSocketServer({
  server, path: '/ws', maxPayload: 4096,
  verifyClient: ({ req }) => { const ip = clientIp(req); return isLocalAddress(ip) || (connCount.get(ip) || 0) < LIMITS.MAX_CONN_PER_IP; },
});
wss.on('connection', (ws, req) => {
  // Oversized or malformed frames raise 'error'; without a listener that would stop the whole server.
  ws.on('error', () => ws.terminate());
  if (shuttingDown) { ws.close(1012, 'Service restart'); return; }
  const ip = clientIp(req), local = isLocalAddress(ip);
  if (!local) {
    connCount.set(ip, (connCount.get(ip) || 0) + 1);
    ws.once('close', () => { const n = (connCount.get(ip) || 1) - 1; if (n <= 0) connCount.delete(ip); else connCount.set(ip, n); });
  }
  ws.alive = true;
  ws.role = null; ws.room = null; ws.pid = null;
  ws.rate = 0; ws.rateT = Date.now();
  ws.on('pong', () => { ws.alive = true; });

  ws.on('message', raw => {
    // simple flood guard: 80 messages per second
    const now = Date.now();
    if (now - ws.rateT > 1000) { ws.rate = 0; ws.rateT = now; }
    if (++ws.rate > 80) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;

    /* ----- TV ----- */
    if (m.t === 'host') {
      if (ws.role === 'player') return;
      // Preserve the advertised QR room code after a process restart. Phones
      // may reconnect before the TV, but should not need to rescan the QR.
      const requested = typeof m.code === 'string' ? m.code.toUpperCase() : '';
      let code = ws.role === 'host' ? ws.room : (/^[ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/.test(requested) ? requested : null);
      let room = code && rooms.get(code);
      // An existing room is only handed back to the TV that holds its secret key,
      // so nobody can take over a room by guessing its code while the TV reconnects.
      const mine = room && (room.host === ws || sameSecret(m.key, room.hostKey));
      if (!mine) {
        const refusal = roomRefusal(ip, local);
        if (refusal) { out(ws, { t: 'err', e: refusal }); return; }
        if (room || !code) code = newCode();
        if (!code) { out(ws, { t: 'err', e: 'full' }); return; }
        room = { host: null, hostKey: crypto.randomBytes(16).toString('hex'), creatorIp: local ? null : ip, players: new Map(), last: now };
        rooms.set(code, room);
      } else if (room.host && room.host !== ws) {
        try { room.host.close(4009, 'Session opened elsewhere'); } catch (e) { /* gone */ }
      }
      room.host = ws; room.last = now;
      ws.role = 'host'; ws.room = code;
      out(ws, { t: 'room', code, key: room.hostKey, pids: [...room.players.keys()] });
      for (const [pid, pws] of room.players) out(ws, { t: 'join', pid, name: pws.name, swirl: pws.swirl });
      return;
    }
    if (ws.role === 'host') {
      const room = rooms.get(ws.room); if (!room) return;
      room.last = now;
      if (m.t === 'to' && typeof m.pid === 'string') out(room.players.get(m.pid), m.m);
      else if (m.t === 'all') for (const pws of room.players.values()) out(pws, m.m);
      return;
    }

    /* ----- phone ----- */
    if (m.t === 'join') {
      if (ws.role === 'host') return;
      const code = String(m.code || '').toUpperCase().slice(0, 4);
      // Wrong codes use up part of this address's guessing budget.
      if (!local && badLookups.blocked(ip)) { out(ws, { t: 'err', e: 'noroom' }); return; }
      const room = rooms.get(code);
      if (!room) { if (!local) badLookups(ip); out(ws, { t: 'err', e: 'noroom' }); return; }
      // Phone ids look like play.html's 'p' + letters/digits, so a phone cannot pose as
      // the TV's own 'tv' id or a keyboard racer ('kb0').
      const pid = typeof m.pid === 'string' ? m.pid : '';
      if (!/^p[a-z0-9]{4,23}$/.test(pid)) return;
      // One phone holds one seat: joining again under a new id gives up the old one.
      if (ws.role === 'player' && (ws.room !== code || ws.pid !== pid)) removePlayer(ws, true);
      const old = room.players.get(pid);
      if (!old && room.players.size >= LIMITS.MAX_PLAYERS_PER_ROOM) { out(ws, { t: 'full' }); return; }
      if (old && old !== ws) { old.replaced = true; try { old.close(4009, 'Session opened elsewhere'); } catch (e) { /* gone */ } }
      ws.role = 'player'; ws.room = code; ws.pid = pid;
      ws.name = cleanName(m.name);
      ws.swirl = Number.isInteger(m.swirl) && m.swirl >= 0 && m.swirl < 12 ? m.swirl : 0;
      room.players.set(pid, ws); room.last = now;
      if (room.host && room.host.readyState === 1) out(room.host, { t: 'join', pid, name: ws.name, swirl: ws.swirl });
      else out(ws, { t: 'wait' });
      return;
    }
    if (ws.role === 'player') {
      const room = rooms.get(ws.room); if (!room) return;
      // A superseded tab cannot continue sending race/party inputs.
      if (room.players.get(ws.pid) !== ws) return;
      room.last = now;
      if (m.t === 'in' && (m.k === 'p' || m.k === 'r' || m.k === 'i')) out(room.host, { t: 'in', pid: ws.pid, k: m.k });
      else if (m.t === 'act' && typeof m.a === 'string') out(room.host, { t: 'act', pid: ws.pid, a: m.a.slice(0, 16), v: m.v });
    }
  });

  ws.on('close', () => {
    const room = ws.room && rooms.get(ws.room);
    if (!room) return;
    if (ws.role === 'host' && room.host === ws) room.host = null;
    if (ws.role === 'player') removePlayer(ws, !ws.replaced);
  });
});

// heartbeat + cleanup
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; try { ws.ping(); } catch (e) { /* closed */ }
  }
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (!room.host && room.players.size === 0 && now - room.last > 10 * 60 * 1000) rooms.delete(code);
    else if (now - room.last > ROOM_IDLE_MS) rooms.delete(code);
  }
  badLookups.sweep(now);
}, 25000);

server.on('close', () => clearInterval(heartbeat));

function gracefulShutdown(signal) {
  if (shuttingDown) return; // Render may send more than one signal.
  shuttingDown = true;
  clearInterval(heartbeat);
  console.log(`Marble Rush received ${signal}; closing connections for service restart`);

  // Hard deadline: never block a Render deployment on a stale upgraded socket.
  const deadline = setTimeout(() => {
    for (const socket of wss.clients) socket.terminate();
    process.exit(0);
  }, 9500);

  let httpClosed = false;
  let wsClosed = false;
  function finish() {
    if (!httpClosed || !wsClosed) return;
    clearTimeout(deadline);
    process.exit(0);
  }

  // Stop accepting new HTTP and WebSocket upgrades before notifying clients.
  server.close(() => { httpClosed = true; finish(); });
  for (const socket of wss.clients) {
    if (socket.readyState !== 1) { socket.terminate(); continue; }
    try {
      socket.send(JSON.stringify({ t: 'restart', message: 'Server restarting, reconnecting…' }), () => {
        if (socket.readyState === 1) socket.close(1012, 'Service restart');
      });
    } catch (e) { socket.terminate(); }
  }
  wss.close(() => { wsClosed = true; finish(); });
}

process.on('uncaughtException', e => console.error('Uncaught exception', e));
process.on('unhandledRejection', e => console.error('Unhandled rejection', e));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

server.listen(PORT, () => console.log(`Marble Rush running on port ${server.address().port}`));
