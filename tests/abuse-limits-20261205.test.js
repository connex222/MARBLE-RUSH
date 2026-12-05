/* Abuse limits added in the 5 December 2026 security review. */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { WebSocket } = require('ws');
const ROOT = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function startServer() {
  const child = spawn(process.execPath, ['server/server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: '0', TRUST_PROXY: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stderr.on('data', c => { stderr += c; });
  const sockets = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error('server startup timed out')); }, 7000);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      const match = /running on port (\d+)/.exec(stdout);
      if (!match) return;
      clearTimeout(timer);
      const port = Number(match[1]);
      resolve({
        child, port, stderr: () => stderr,
        connect(ip) {
          return new Promise((res, rej) => {
            const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws', { headers: { 'X-Forwarded-For': ip } });
            sockets.push(ws); ws.inbox = [];
            ws.on('message', d => ws.inbox.push(JSON.parse(d.toString())));
            ws.on('error', () => {});
            ws.once('open', () => res(ws));
            ws.once('unexpected-response', (_q, r) => rej(Object.assign(Error('HTTP ' + r.statusCode), { status: r.statusCode })));
          });
        },
        async rooms() { return (await (await fetch('http://127.0.0.1:' + port + '/health')).json()).rooms; },
        stop() { sockets.forEach(s => s.terminate()); child.kill('SIGKILL'); },
      });
    });
    child.on('exit', code => { clearTimeout(timer); reject(Error('server exited ' + code + ': ' + stderr)); });
  });
}

// Sends a message and waits for the first new reply whose type is in `want`.
function ask(ws, msg, want, ms = 3000) {
  const start = ws.inbox.length;
  ws.send(JSON.stringify(msg));
  return waitFor(ws, want, start, ms);
}
function waitFor(ws, want, start = 0, ms = 3000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + ms;
    (function poll() {
      const hit = ws.inbox.slice(start).find(m => want.includes(m.t));
      if (hit) return resolve(hit);
      if (Date.now() > deadline) return reject(Error('no ' + want.join('/') + ' reply'));
      setTimeout(poll, 10);
    })();
  });
}
function rawGet(port, p) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write('GET ' + p + ' HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    let out = ''; s.on('data', c => { out += c; }); s.on('end', () => resolve(out)); s.on('error', reject);
  });
}

test('malformed addresses get 400 instead of stopping the server', async () => {
  const s = await startServer();
  try {
    for (const p of ['//[', '/%E0', '/%', '/assets/a%00b.webp']) assert.match(await rawGet(s.port, p), /^HTTP\/1\.1 400/, p);
    await sleep(100);
    assert.equal(s.child.exitCode, null, s.stderr());
    assert.equal(await s.rooms(), 0);
  } finally { s.stop(); }
});

test('an oversized WebSocket frame closes only that socket', async () => {
  const s = await startServer();
  try {
    const ws = await s.connect('203.0.113.80');
    const closed = new Promise(r => ws.once('close', r));
    ws.send('x'.repeat(5000));
    await closed; await sleep(100);
    assert.equal(s.child.exitCode, null);
    assert.doesNotMatch(s.stderr(), /Uncaught|Unhandled/);
    assert.equal(await s.rooms(), 0);
  } finally { s.stop(); }
});

test('a TV that asks to host again keeps its one room', async () => {
  const s = await startServer();
  try {
    const tv = await s.connect('203.0.113.5');
    const first = await ask(tv, { t: 'host' }, ['room']);
    for (let i = 0; i < 20; i++) assert.equal((await ask(tv, { t: 'host' }, ['room'])).code, first.code);
    assert.equal(await s.rooms(), 1);
  } finally { s.stop(); }
});

test('one public address can open at most 3 rooms; home networks are not capped', async () => {
  const s = await startServer();
  try {
    for (let i = 0; i < 3; i++) await ask(await s.connect('203.0.113.6'), { t: 'host' }, ['room']);
    const denied = await ask(await s.connect('203.0.113.6'), { t: 'host' }, ['room', 'err']);
    assert.deepEqual([denied.t, denied.e], ['err', 'toomany']);
    await ask(await s.connect('198.51.100.6'), { t: 'host' }, ['room']);
    for (let i = 0; i < 5; i++) await ask(await s.connect('192.168.1.40'), { t: 'host' }, ['room']);
    assert.equal(await s.rooms(), 9);
  } finally { s.stop(); }
});

test('a room whose TV is reconnecting can only be reclaimed with its secret key', async () => {
  const s = await startServer();
  try {
    const tv = await s.connect('198.51.100.10');
    const { code, key } = await ask(tv, { t: 'host' }, ['room']);
    assert.match(key, /^[0-9a-f]{32}$/);
    const phone = await s.connect('198.51.100.11');
    phone.send(JSON.stringify({ t: 'join', code, pid: 'pamy01', name: 'Amy', swirl: 1 }));
    await waitFor(tv, ['join']);
    tv.close(); await sleep(150);
    const thief = await s.connect('203.0.113.12');
    const stolen = await ask(thief, { t: 'host', code }, ['room']);
    assert.notEqual(stolen.code, code);
    assert.deepEqual(stolen.pids, []);
    const back = await s.connect('198.51.100.10');
    const again = await ask(back, { t: 'host', code, key }, ['room']);
    assert.equal(again.code, code);
    assert.deepEqual(again.pids, ['pamy01']);
  } finally { s.stop(); }
});

test('after a server restart the TV gets its old code back even with no room', async () => {
  const s = await startServer();
  try {
    const tv = await s.connect('198.51.100.13');
    assert.equal((await ask(tv, { t: 'host', code: 'BCDF', key: 'stale' }, ['room'])).code, 'BCDF');
  } finally { s.stop(); }
});

test('one public address can hold at most 20 WebSocket connections', async () => {
  const s = await startServer();
  try {
    const mine = [];
    for (let i = 0; i < 20; i++) mine.push(await s.connect('203.0.113.9'));
    await assert.rejects(s.connect('203.0.113.9'), e => e.status >= 400);
    mine.pop().close(); await sleep(200);
    await s.connect('203.0.113.9');
    await s.connect('10.0.0.9');
  } finally { s.stop(); }
});

test('guessing room codes is limited to 30 wrong tries a minute', async () => {
  const s = await startServer();
  try {
    const tv = await s.connect('198.51.100.20');
    const { code } = await ask(tv, { t: 'host' }, ['room']);
    const guesser = await s.connect('203.0.113.44');
    const letters = 'BCDFGHJKLMNPQRSTVWXZ';
    for (let i = 0, sent = 0; sent < 30; i++) {
      const guess = 'Q' + letters[Math.floor(i / 20) % 20] + letters[i % 20] + 'B';
      if (guess === code) continue;
      assert.equal((await ask(guesser, { t: 'join', code: guess, pid: 'pguess1', name: 'G' }, ['err'])).e, 'noroom'); sent++;
    }
    const start = guesser.inbox.length;
    guesser.send(JSON.stringify({ t: 'join', code, pid: 'pguess1', name: 'G' }));
    assert.equal((await waitFor(guesser, ['err', 'wait'], start)).t, 'err');
    assert.equal(tv.inbox.some(m => m.t === 'join'), false);
    const friend = await s.connect('198.51.100.21');
    friend.send(JSON.stringify({ t: 'join', code, pid: 'pfriend1', name: 'Pal' }));
    assert.equal((await waitFor(tv, ['join'])).pid, 'pfriend1');
  } finally { s.stop(); }
});

test('one phone holds one seat, and a room stops at 16 players', async () => {
  const s = await startServer();
  try {
    const tv = await s.connect('198.51.100.30');
    const { code } = await ask(tv, { t: 'host' }, ['room']);
    const phone = await s.connect('203.0.113.31');
    for (let i = 0; i < 40; i++) phone.send(JSON.stringify({ t: 'join', code, pid: 'px000' + i, name: 'X' }));
    await sleep(300);
    const again = await ask(tv, { t: 'host' }, ['room']);
    assert.deepEqual(again.pids, ['px00039']);
    for (let i = 0; i < 15; i++) (await s.connect('10.2.0.' + i)).send(JSON.stringify({ t: 'join', code, pid: 'pq000' + i, name: 'Q' }));
    await sleep(300);
    const late = await s.connect('10.2.0.99');
    assert.equal((await ask(late, { t: 'join', code, pid: 'plate1', name: 'L' }, ['full', 'wait', 'err'])).t, 'full');
  } finally { s.stop(); }
});

test('names lose hidden direction-override and zero-width characters but keep emoji joins', async () => {
  const s = await startServer();
  try {
    const tv = await s.connect('198.51.100.40');
    const { code } = await ask(tv, { t: 'host' }, ['room']);
    const a = await s.connect('198.51.100.41');
    a.send(JSON.stringify({ t: 'join', code, pid: 'palice1', name: '‮Al​ice\n', swirl: -1 }));
    const joinA = await waitFor(tv, ['join']);
    assert.equal(joinA.name, 'Alice'); assert.equal(joinA.swirl, 0);
    const start = tv.inbox.length;
    const b = await s.connect('198.51.100.42');
    b.send(JSON.stringify({ t: 'join', code, pid: 'pbob01', name: '\u{1F468}‍\u{1F469}', swirl: 3 }));
    const joinB = await waitFor(tv, ['join'], start);
    assert.equal(joinB.name, '\u{1F468}‍\u{1F469}'); assert.equal(joinB.swirl, 3);
  } finally { s.stop(); }
});

test("phone ids must look like the phone page's own, so nobody can pose as the TV or a keyboard racer", async () => {
  const s = await startServer();
  try {
    const tv = await s.connect('198.51.100.50');
    const { code } = await ask(tv, { t: 'host' }, ['room']);
    const bad = await s.connect('203.0.113.51');
    for (const pid of ['tv', 'kb0', 'cpuabcde', '__proto__', 'P1234', 'p12']) bad.send(JSON.stringify({ t: 'join', code, pid, name: 'X' }));
    await sleep(200);
    assert.equal(tv.inbox.some(m => m.t === 'join'), false);
    bad.send(JSON.stringify({ t: 'join', code, pid: 'pok1234', name: 'X', swirl: 11 }));
    const j = await waitFor(tv, ['join']);
    assert.deepEqual([j.pid, j.swirl], ['pok1234', 11]);
  } finally { s.stop(); }
});
