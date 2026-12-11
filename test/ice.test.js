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

test('the public list never carries TURN credentials, only whether a relay exists', () => {
  const env = { STUN_URLS: 'none', TURN_URLS: 'turn:t.example:3478', TURN_SECRET: 'secret' };
  const config = iceConfig(env, Date.now(), { includeTurn: false });
  assert.deepStrictEqual(config.iceServers, []);
  assert.strictEqual(config.relay, true);
  assert.strictEqual(iceConfig({}, Date.now(), { includeTurn: false }).relay, false);
});

test('credential lifetime is clamped to between 5 minutes and a day', () => {
  const now = Date.UTC(2026, 0, 1);
  const life = (ttl) => Number(iceConfig({ TURN_URLS: 'turn:t', TURN_SECRET: 's', TURN_TTL: ttl }, now).iceServers[1].username.split(':')[0]) - now / 1000;
  assert.strictEqual(life('1'), 300);
  assert.strictEqual(life('9999999'), 86400);
  assert.strictEqual(life(''), 3600);
});

test('GET /config serves the list uncached and without TURN secrets', async () => {
  process.env.TURN_URLS = 'turn:t.example:3478';
  process.env.TURN_SECRET = 'secret';
  process.env.PORT = '0';
  const server = require('../server/server');
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  const response = await fetch(`http://localhost:${server.address().port}/config`);
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.ok(Array.isArray(body.iceServers));
  assert.ok(body.iceServers.every((server) => !server.username && !server.credential));
  assert.strictEqual(body.relay, true);
  delete process.env.TURN_URLS;
  delete process.env.TURN_SECRET;
  for (const path of ['/sw.js', '/manifest.webmanifest']) {
    assert.strictEqual((await fetch(`http://localhost:${server.address().port}${path}`)).status, 200, path);
  }
  server.close();
});
