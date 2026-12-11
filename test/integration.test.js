// Integration tests: HTTP routes and the WebSocket signaling protocol.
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

async function hostRoom(options = {}) {
  const owner = await client();
  owner.sendJ({ type: 'create-room' });
  const room = await owner.next();
  owner.sendJ({ type: 'create-invite', ...options });
  const { ticket } = await owner.next();
  return { owner, room, ticket };
}

async function join(room, ticket, intro) {
  const ws = await client();
  ws.sendJ({ type: 'join-room', roomCode: room.roomCode, ticket, intro });
  return { ws, reply: await ws.next() };
}

test('create, invite, join, signal and leave without any names on the server', async () => {
  const { owner, room, ticket } = await hostRoom();
  assert.match(room.roomCode, /^DL-[A-Z0-9]{5}$/);
  const { ws, reply } = await join(room, ticket);
  assert.strictEqual(reply.type, 'room-joined');
  assert.deepStrictEqual(reply.peers, [room.userId]);
  const joined = await owner.next();
  assert.deepStrictEqual([joined.type, joined.userId, joined.member.perms.send], ['peer-joined', reply.userId, true]);
  ws.sendJ({ type: 'signal', target: room.userId, data: { sdp: 'offer' } });
  assert.strictEqual((await owner.next()).data.sdp, 'offer');
  ws.sendJ({ type: 'leave-room' });
  assert.strictEqual((await owner.next()).type, 'peer-left');
  owner.close(); ws.close();
});

test('ICE servers reach admitted members only, and can be refreshed', async () => {
  const { owner, room, ticket } = await hostRoom();
  assert.ok(Array.isArray(room.ice), 'room-created carries ICE servers');
  const { ws, reply } = await join(room, ticket);
  assert.ok(Array.isArray(reply.ice), 'room-joined carries ICE servers');
  await owner.next(); // peer-joined
  ws.sendJ({ type: 'ice-refresh' });
  const refreshed = await ws.next();
  assert.strictEqual(refreshed.type, 'ice');
  assert.ok(Array.isArray(refreshed.ice));
  // A socket that never joined a room gets nothing.
  const stranger = await client();
  stranger.sendJ({ type: 'ice-refresh' });
  stranger.sendJ({ type: 'create-room' });
  assert.strictEqual((await stranger.next()).type, 'room-created');
  owner.close(); ws.close(); stranger.close();
});

test('approval holds a device outside the room until the owner accepts', async () => {
  const { owner, room, ticket } = await hostRoom();
  owner.sendJ({ type: 'set-policy', approval: true });
  assert.strictEqual((await owner.next()).policy.approval, true);
  const { ws, reply } = await join(room, ticket, 'sealed-intro');
  assert.strictEqual(reply.type, 'waiting-approval');
  const request = await owner.next();
  assert.deepStrictEqual([request.type, request.intro], ['join-request', 'sealed-intro']);
  ws.sendJ({ type: 'signal', target: room.userId, data: 'early' });
  owner.sendJ({ type: 'decide', userId: reply.userId, approve: true });
  assert.strictEqual((await ws.next()).type, 'approved');
  assert.strictEqual((await owner.next()).type, 'peer-joined', 'the pending signal must not be relayed');
  owner.close(); ws.close();
});

test('destroying a room notifies everyone and kills the invitation', async () => {
  const { owner, room, ticket } = await hostRoom();
  const { ws } = await join(room, ticket);
  await owner.next();
  owner.sendJ({ type: 'destroy-room' });
  assert.strictEqual((await ws.next()).type, 'room-destroyed');
  assert.strictEqual((await join(room, ticket)).reply.code, 'ROOM_NOT_FOUND');
  owner.close(); ws.close();
});

test('a dropped socket can resume without peers seeing it leave', async () => {
  const { owner, room, ticket } = await hostRoom();
  const { ws, reply } = await join(room, ticket);
  await owner.next();
  ws.terminate();
  const back = await client();
  back.sendJ({ type: 'resume', roomCode: room.roomCode, userId: reply.userId, token: 'wrong' });
  assert.strictEqual((await back.next()).code, 'RESUME_FAILED');
  back.sendJ({ type: 'resume', roomCode: room.roomCode, userId: reply.userId, token: reply.token });
  assert.strictEqual((await back.next()).type, 'resumed');
  await new Promise((r) => setTimeout(r, 400));
  back.sendJ({ type: 'signal', target: room.userId, data: 1 });
  assert.strictEqual((await owner.next()).type, 'signal');
  owner.close(); back.close();
});

test('two server instances sharing Redis can pair users', async () => {
  const http = require('http');
  const { WebSocketServer } = require('ws');
  const RedisMock = require('ioredis-mock');
  const { redisStorage } = require('../server/storage');
  const { attachSignaling } = require('../server/signaling');
  const start = async () => {
    const srv = http.createServer();
    attachSignaling(new WebSocketServer({ server: srv }), { storage: redisStorage(new RedisMock()), graceMs: 100 });
    await new Promise((r) => srv.listen(0, r));
    return { srv, url: `ws://localhost:${srv.address().port}` };
  };
  const one = await start(), two = await start();
  const main = wsUrl;
  wsUrl = one.url;
  const { owner, room, ticket } = await hostRoom();
  wsUrl = two.url;
  const { ws, reply } = await join(room, ticket);
  wsUrl = main;
  assert.deepStrictEqual(reply.peers, [room.userId]);
  assert.strictEqual((await owner.next()).type, 'peer-joined');
  ws.close();
  assert.strictEqual((await owner.next()).type, 'peer-left');
  owner.close(); one.srv.close(); two.srv.close();
});

test('kick tells the target and the others', async () => {
  const { owner, room, ticket } = await hostRoom();
  const { ws, reply } = await join(room, ticket);
  await owner.next();
  owner.sendJ({ type: 'kick', userId: reply.userId, block: true });
  assert.strictEqual((await ws.next()).type, 'kicked');
  assert.deepStrictEqual(await owner.next(), { type: 'peer-left', userId: reply.userId, kicked: true });
  assert.strictEqual((await join(room, ticket)).reply.code, 'INVITE_INVALID');
  owner.close(); ws.close();
});

test('failed joins are rate limited', async () => {
  const c = await client();
  let last;
  for (let i = 0; i < 14; i++) {
    c.sendJ({ type: 'join-room', roomCode: 'DL-QQQQQ', ticket: 'x' });
    last = (await c.next()).code;
  }
  assert.strictEqual(last, 'RATE_LIMITED');
  c.close();
});

test('malformed JSON values never crash the server', async () => {
  const c = await client();
  for (const raw of ['null', '42', '"str"', '[]', 'true', '{"type":"signal","target":{"x":1}}']) {
    c.send(raw);
  }
  // 5 BAD_JSON errors; the bad signal is silently ignored
  for (let i = 0; i < 5; i++) assert.strictEqual((await c.next()).code, 'BAD_JSON');
  c.sendJ({ type: 'create-room', });
  assert.strictEqual((await c.next()).type, 'room-created');
  c.close();
});

test('oversized websocket frames are rejected', async () => {
  const c = await client();
  const closed = new Promise((r) => c.on('close', (code) => r(code)));
  c.send('x'.repeat(200 * 1024));
  assert.strictEqual(await closed, 1009); // "message too big"
});

test('security headers are set', async () => {
  const r = await fetch(base + '/');
  assert.match(r.headers.get('content-security-policy'), /script-src 'self';/);
  assert.match(r.headers.get('strict-transport-security'), /max-age/);
  assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(r.headers.get('x-frame-options'), 'DENY');
  assert.strictEqual(r.headers.get('x-powered-by'), null);
});

test('peer-supplied file names/paths are sanitized', () => {
  const ctx = { window: {}, EventTarget, console };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/js/transfer.js'), 'utf8'), ctx);
  Object.assign(ctx, ctx.window.DropLinkTransfer);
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
