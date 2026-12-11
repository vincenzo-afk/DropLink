const { test } = require('node:test');
const assert = require('node:assert');
require('../client/js/secure');
const S = globalThis.DropLinkSecure;

async function party(secret, password) {
  return {
    authKey: await S.deriveRoomAuthKey(secret, password),
    identity: await S.createIdentity(),
    ephemeral: await S.createEphemeral(),
  };
}

const exchange = async (a, b) => S.verifyHello({
  authKey: b.authKey, from: 'a', to: 'b',
  hello: await S.createHello({ ...a, from: 'a', to: 'b' }),
});

test('invitation secrets carry 128 bits and do not repeat', () => {
  const seen = new Set(Array.from({ length: 100 }, S.createSecret));
  assert.strictEqual(seen.size, 100);
  assert.strictEqual(S.fromBase64Url([...seen][0]).length, 16);
});

test('handshake requires the same secret and password', async () => {
  const secret = S.createSecret();
  const a = await party(secret, 'pw');
  assert.ok(await exchange(a, await party(secret, 'pw')));
  assert.strictEqual(await exchange(a, await party(secret, 'wrong')), null);
  assert.strictEqual(await exchange(a, await party(S.createSecret(), 'pw')), null);
});

test('a tampered or replayed hello is rejected', async () => {
  const secret = S.createSecret();
  const a = await party(secret), b = await party(secret);
  const hello = await S.createHello({ ...a, from: 'a', to: 'b' });
  const swapped = { ...hello, ephemeral: S.toBase64Url((await S.createEphemeral()).publicRaw) };
  assert.strictEqual(await S.verifyHello({ authKey: b.authKey, hello: swapped, from: 'a', to: 'b' }), null);
  assert.strictEqual(await S.verifyHello({ authKey: b.authKey, hello, from: 'a', to: 'c' }), null);
});

test('session keys agree, frames round-trip and old keys cannot read new frames', async () => {
  const a = await S.createEphemeral(), b = await S.createEphemeral();
  const ka = await S.deriveSessionKey(a.privateKey, b.publicRaw, 'x');
  const kb = await S.deriveSessionKey(b.privateKey, a.publicRaw, 'x');
  const frame = await S.seal(ka, 0, { type: 'file-meta', name: 'secret-plan.pdf' });
  assert.strictEqual((await S.open(new Map([[0, kb]]), frame)).json.name, 'secret-plan.pdf');
  assert.ok(!Buffer.from(frame).includes('secret-plan'), 'metadata must be encrypted');

  const bytes = await S.seal(ka, 0, new Uint8Array([1, 2, 3]));
  assert.deepStrictEqual([...(await S.open(new Map([[0, kb]]), bytes)).bytes], [1, 2, 3]);

  const next = await S.createEphemeral();
  const rotated = await S.deriveSessionKey(next.privateKey, b.publicRaw, 'x');
  await assert.rejects(S.open(new Map([[0, rotated]]), frame));
});

test('safety numbers match from both sides', async () => {
  const a = await S.createIdentity(), b = await S.createIdentity();
  const n = await S.safetyNumber(a.publicRaw, b.publicRaw);
  assert.match(n, /^\d{5}( \d{5}){3}$/);
  assert.strictEqual(n, await S.safetyNumber(b.publicRaw, a.publicRaw));
});

test('introductions are readable only with the invite secret', async () => {
  const secret = S.createSecret();
  const sealed = await S.sealIntro(secret, { name: 'Bob' });
  assert.ok(!sealed.includes('Bob'));
  assert.strictEqual((await S.openIntro(secret, sealed)).name, 'Bob');
  await assert.rejects(S.openIntro(S.createSecret(), sealed));
});
