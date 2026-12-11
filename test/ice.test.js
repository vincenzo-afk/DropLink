// ICE configuration: STUN defaults, TURN credentials and the /config endpoint.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { iceConfig } = require('../server/ice');

test('defaults to public STUN and no relay', () => {
  const config = iceConfig({});
  assert.strictEqual(config.turn, false);
  assert.deepStrictEqual(config.iceServers[0].urls, ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302']);
});

test('STUN can be replaced or switched off', () => {
  assert.deepStrictEqual(iceConfig({ STUN_URLS: 'stun:stun.example.org:3478' }).iceServers, [{ urls: ['stun:stun.example.org:3478'] }]);
  assert.deepStrictEqual(iceConfig({ STUN_URLS: 'none' }).iceServers, []);
});

test('static TURN credentials are passed through', () => {
  const config = iceConfig({ STUN_URLS: 'none', TURN_URLS: 'turn:t.example:3478, turns:t.example:443?transport=tcp', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'p' });
  assert.deepStrictEqual(config.iceServers, [{ urls: ['turn:t.example:3478', 'turns:t.example:443?transport=tcp'], username: 'u', credential: 'p' }]);
  assert.strictEqual(config.turn, true);
});

test('shared-secret TURN credentials expire and verify like coturn expects', () => {
  const now = Date.UTC(2026, 0, 1);
  const config = iceConfig({ STUN_URLS: 'none', TURN_URLS: 'turn:t.example:3478', TURN_SECRET: 'secret', TURN_TTL: '600' }, now);
  const [{ username, credential }] = config.iceServers;
  assert.strictEqual(username, `${now / 1000 + 600}:droplink`);
  assert.strictEqual(credential, crypto.createHmac('sha1', 'secret').update(username).digest('base64'));
});

test('TURN without credentials is ignored rather than sent half-configured', () => {
  assert.strictEqual(iceConfig({ TURN_URLS: 'turn:t.example:3478' }).turn, false);
});

test('GET /config serves the list uncached', async () => {
  process.env.PORT = '0';
  const server = require('../server/server');
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  const response = await fetch(`http://localhost:${server.address().port}/config`);
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.headers.get('cache-control'), 'no-store');
  assert.ok(Array.isArray((await response.json()).iceServers));
  for (const path of ['/sw.js', '/manifest.webmanifest']) {
    assert.strictEqual((await fetch(`http://localhost:${server.address().port}${path}`)).status, 200, path);
  }
  server.close();
});
