// Integration tests: HTTP routes, WebSocket signaling, client crypto.
// Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const WebSocket = require('ws');

process.env.PORT = '0';
process.env.RESUME_GRACE_MS = '200';
let base, wsUrl, server;

before(async () => {
  ({ server } = require('../server/server'));
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  const { port } = server.address();
  base = `http://localhost:${port}`;
  wsUrl = `ws://localhost:${port}`;
});
after(() => { server.close(); setTimeout(() => process.exit(0), 50).unref(); });

function client() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const queue = [], waiters = [];
    ws.on('message', (d) => { const m = JSON.parse(d); const w = waiters.shift(); w ? w(m) : queue.push(m); });
    ws.next = () => new Promise((r) => (queue.length ? r(queue.shift()) : waiters.push(r)));
    ws.sendJ = (o) => ws.send(JSON.stringify(o));
    ws.on('open', () => resolve(ws)); ws.on('error', reject);
  });
}

test('static pages and health', async () => {
  for (const p of ['/', '/room', '/favicon.ico', '/js/app.js', '/css/style.css', '/assets/logo.svg']) {
    const r = await fetch(base + p); assert.strictEqual(r.status, 200, p);
  }
  const h = await (await fetch(base + '/health')).json();
  assert.strictEqual(h.status, 'ok');
});

test('preview rejects bad urls', async () => {
  assert.strictEqual((await fetch(base + '/api/preview?url=ftp://x')).status, 400);
  assert.strictEqual((await fetch(base + '/api/preview?url=notaurl')).status, 400);
});

test('room create / join / signal / leave', async () => {
  const a = await client(), b = await client();
  a.sendJ({ type: 'create-room', username: '  Alice  ' });
  const created = await a.next();
  assert.strictEqual(created.type, 'room-created');
  assert.match(created.roomCode, /^DL-[A-Z0-9]{5}$/);
  assert.strictEqual(created.username, 'Alice');

  b.sendJ({ type: 'join-room', roomCode: created.roomCode.toLowerCase(), username: 'Bob' });
  const joined = await b.next();
  assert.strictEqual(joined.type, 'room-joined');
  assert.deepStrictEqual(joined.peers.map((p) => p.username), ['Alice']);
  const pj = await a.next();
  assert.strictEqual(pj.type, 'peer-joined'); assert.strictEqual(pj.username, 'Bob');

  b.sendJ({ type: 'signal', target: created.userId, data: { sdp: 'offer' } });
  const sig = await a.next();
  assert.deepStrictEqual([sig.type, sig.from, sig.data.sdp], ['signal', joined.userId, 'offer']);

  b.close();
  const left = await a.next();
  assert.deepStrictEqual([left.type, left.userId], ['peer-left', joined.userId]);
  a.close();
});

test('error handling', async () => {
  const c = await client();
  c.sendJ({ type: 'join-room', roomCode: 'bad', username: 'x' });
  assert.strictEqual((await c.next()).code, 'INVALID_CODE');
  c.sendJ({ type: 'join-room', roomCode: 'DL-ZZZZZ', username: 'x' });
  assert.strictEqual((await c.next()).code, 'ROOM_NOT_FOUND');
  c.send('not json');
  assert.strictEqual((await c.next()).code, 'BAD_JSON');
  c.sendJ({ type: 'nope' });
  assert.strictEqual((await c.next()).code, 'UNKNOWN_TYPE');
  c.sendJ({ type: 'create-room', username: '' });
  assert.match((await c.next()).username, /^Guest-\d{4}$/);
  c.close();
});

test('client crypto round-trip (AES-256-GCM)', async () => {
  const ctx = { window: {}, crypto: globalThis.crypto, TextEncoder, TextDecoder, btoa, atob, Uint8Array };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/js/crypto.js'), 'utf8'), ctx);
  const C = ctx.window.DropLinkCrypto;
  const k1 = await C.deriveRoomKey('DL-ABCDE'), k2 = await C.deriveRoomKey('DL-ABCDE'), bad = await C.deriveRoomKey('DL-XXXXX');
  const data = new TextEncoder().encode('hello p2p world').buffer;
  const enc = await C.encryptBuffer(k1, data);
  assert.strictEqual(new TextDecoder().decode(await C.decryptBuffer(k2, enc)), 'hello p2p world');
  await assert.rejects(C.decryptBuffer(bad, enc));
});

test('malformed JSON values never crash the server', async () => {
  const c = await client();
  for (const raw of ['null', '42', '"str"', '[]', 'true', '{"type":"signal","target":{"x":1}}']) {
    c.send(raw);
  }
  // 5 BAD_JSON errors; the bad signal is silently ignored
  for (let i = 0; i < 5; i++) assert.strictEqual((await c.next()).code, 'BAD_JSON');
  c.sendJ({ type: 'create-room', username: 'still-alive' });
  assert.strictEqual((await c.next()).type, 'room-created');
  c.close();
});

test('oversized websocket frames are rejected', async () => {
  const c = await client();
  const closed = new Promise((r) => c.on('close', (code) => r(code)));
  c.send('x'.repeat(200 * 1024));
  assert.strictEqual(await closed, 1009); // "message too big"
});

test('switching rooms leaves the previous one', async () => {
  const a = await client(), b = await client();
  a.sendJ({ type: 'create-room', username: 'A' });
  const r1 = await a.next();
  b.sendJ({ type: 'join-room', roomCode: r1.roomCode, username: 'B' });
  await b.next(); await a.next();
  b.sendJ({ type: 'create-room', username: 'B' });
  assert.strictEqual((await b.next()).type, 'room-created');
  const left = await a.next();
  assert.strictEqual(left.type, 'peer-left');
  a.close(); b.close();
});

test('link preview refuses internal addresses (SSRF)', async () => {
  const port = new URL(base).port;
  for (const u of [
    `http://127.0.0.1:${port}/`, `http://localhost:${port}/`, 'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/', 'http://192.168.1.1/', `http://[::1]:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`,
    'http://0.0.0.0/', `http://user:pw@example.com/`,
  ]) {
    const r = await fetch(`${base}/api/preview?url=${encodeURIComponent(u)}`);
    const body = r.status === 200 ? await r.json() : null;
    assert.ok(r.status === 400 || body.title === null, `leaked ${u}: ${JSON.stringify(body)}`);
  }
});

test('security headers are set', async () => {
  const r = await fetch(base + '/');
  assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(r.headers.get('x-frame-options'), 'DENY');
  assert.strictEqual(r.headers.get('x-powered-by'), null);
});

test('rooms with members are not evicted for P2P-only activity; empty rooms are', async (t) => {
  const rm = require('../server/roomManager');
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const busy = rm.createRoom('a').roomCode;
  const empty = rm.createRoom('b');
  rm.leaveRoom(empty.roomCode, empty.userId);
  const timer = rm.startCleanupSweep();
  t.mock.timers.tick(31 * 60 * 1000);
  clearInterval(timer);
  assert.ok(rm.roomExists(busy), 'occupied room evicted');
  assert.ok(!rm.roomExists(empty.roomCode), 'empty room kept');
});

test('peer-supplied file names/paths are sanitized', () => {
  const ctx = { window: {}, EventTarget, console };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/js/webrtc.js'), 'utf8'), ctx);
  assert.strictEqual(ctx.sanitizeRelativePath('../../etc/passwd'), 'etc/passwd');
  assert.strictEqual(ctx.sanitizeRelativePath('folder/./sub/../x.txt'), 'folder/sub/x.txt');
  assert.strictEqual(ctx.sanitizeRelativePath('C:\\Windows\\x.dll'), 'Windows/x.dll');
  assert.strictEqual(ctx.sanitizeRelativePath('/abs/path'), 'abs/path');
  assert.strictEqual(ctx.sanitizeRelativePath('..'), null);
  assert.strictEqual(ctx.sanitizeRelativePath(42), null);
  assert.strictEqual(ctx.sanitizeFileName('../../evil.exe'), 'evil.exe');
  assert.strictEqual(ctx.sanitizeFileName('..'), 'file');
  assert.strictEqual(ctx.sanitizeFileName(undefined), 'file');
});

test('a dropped socket can resume without peers seeing it leave', async () => {
  const a = await client(), b = await client();
  a.sendJ({ type: 'create-room', username: 'A' });
  const room = await a.next();
  b.sendJ({ type: 'join-room', roomCode: room.roomCode, username: 'B' });
  const joined = await b.next();
  await a.next();

  b.terminate();
  const b2 = await client();
  b2.sendJ({ type: 'resume', roomCode: room.roomCode, userId: joined.userId, token: 'wrong' });
  assert.strictEqual((await b2.next()).code, 'RESUME_FAILED');
  b2.sendJ({ type: 'resume', roomCode: room.roomCode, userId: joined.userId, token: joined.token });
  assert.deepStrictEqual((await b2.next()).peers.map((p) => p.username), ['A']);
  await new Promise((r) => setTimeout(r, 400)); // past the grace period
  b2.sendJ({ type: 'signal', target: room.userId, data: 1 });
  assert.strictEqual((await a.next()).type, 'signal', 'no peer-left should come first');
  a.close(); b2.close();
});

test('two server instances sharing Redis can pair users', async () => {
  const http = require('http');
  const { WebSocketServer } = require('ws');
  const RedisMock = require('ioredis-mock');
  const { redisStore } = require('../server/store');
  const { attachSignaling } = require('../server/signaling');
  const start = async () => {
    const srv = http.createServer();
    const wss = new WebSocketServer({ server: srv });
    attachSignaling(wss, { store: redisStore(new RedisMock()), graceMs: 100 });
    await new Promise((r) => srv.listen(0, r));
    return { srv, url: `ws://localhost:${srv.address().port}` };
  };
  const one = await start(), two = await start();
  const main = wsUrl;
  wsUrl = one.url; const a = await client();
  wsUrl = two.url; const b = await client();
  wsUrl = main;

  a.sendJ({ type: 'create-room', username: 'A' });
  const room = await a.next();
  b.sendJ({ type: 'join-room', roomCode: room.roomCode, username: 'B' });
  const joined = await b.next();
  assert.deepStrictEqual(joined.peers.map((p) => p.username), ['A']);
  assert.strictEqual((await a.next()).type, 'peer-joined');
  b.sendJ({ type: 'signal', target: room.userId, data: { sdp: 'x' } });
  assert.strictEqual((await a.next()).data.sdp, 'x');
  b.close();
  assert.strictEqual((await a.next()).type, 'peer-left');
  a.close(); one.srv.close(); two.srv.close();
});

test('repeated wrong room codes are rate limited', async () => {
  const c = await client();
  let last;
  for (let i = 0; i < 14; i++) {
    c.sendJ({ type: 'join-room', roomCode: 'DL-QQQQQ' });
    last = (await c.next()).code;
  }
  assert.strictEqual(last, 'RATE_LIMITED');
  c.close();
});
