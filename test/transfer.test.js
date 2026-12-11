const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
require('../client/js/sha256');
require('../client/js/transfer');
const { TransferManager } = globalThis.DropLinkTransfer;

/** Two managers wired back to back; `net` can drop or corrupt traffic. */
function pair(receiverOptions = {}) {
  const net = { up: true, corrupt: 0 };
  const files = [];
  const sides = {};
  const link = (to, from) => ({
    send: async (_, msg) => { if (net.up) setImmediate(() => sides[to].handle(from, structuredClone(msg))); },
    sendBytes: async (_, bytes) => {
      if (!net.up) return;
      const copy = Uint8Array.from(bytes);
      if (net.corrupt > 0 && net.corrupt--) copy[copy.length - 1] ^= 1;
      await new Promise(setImmediate);
      sides[to].handleBytes(from, copy);
    },
    maxPayload: () => 64 * 1024,
    buffered: () => 0,
  });
  const createSink = async () => {
    const chunks = [];
    return {
      write: async (b) => chunks.push(Buffer.from(b)),
      close: async () => ({ blob: Buffer.concat(chunks), dispose() {} }),
      abort: async () => (chunks.length = 0),
    };
  };
  sides.a = new TransferManager({ link: link('b', 'a'), createSink });
  sides.b = new TransferManager({
    link: link('a', 'b'), createSink, shouldAccept: () => true,
    onFile: (r, blob) => files.push({ name: r.name, blob }), ...receiverOptions,
  });
  return { ...sides, net, files };
}

const until = async (condition) => {
  for (let i = 0; i < 5000; i++) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error('timed out');
};
const make = (size, name = 'a.bin') => {
  const data = crypto.randomBytes(size);
  return { data, file: new File([data], name) };
};
const only = (side) => [...side.records.values()][0];

test('accepted files arrive intact and both sides see verification', async () => {
  const { a, b, files } = pair();
  const { data, file } = make(3 * 1024 * 1024 + 7);
  await a.queue(file, null, ['b']);
  await until(() => only(a).state === 'done');
  assert.ok(files[0].blob.equals(data));
  assert.strictEqual(only(b).hash, crypto.createHash('sha256').update(data).digest('hex'));
});

test('nothing is transferred until accepted, and rejection reaches the sender', async () => {
  const { a, b, files } = pair({ shouldAccept: () => false });
  await a.queue(make(1000).file, null, ['b']);
  await until(() => b.records.size === 1);
  assert.deepStrictEqual([only(b).state, only(b).done], ['offered', 0]);
  await b.reject(only(b).key);
  await until(() => only(a).state === 'rejected');
  assert.strictEqual(files.length, 0);
});

test('pause stops the flow and resume finishes it', async () => {
  const { a, b, files } = pair();
  const { data, file } = make(2 * 1024 * 1024);
  await a.queue(file, null, ['b']);
  await until(() => only(b) && only(b).offset > 0);
  await b.setPaused(only(b).key, true);
  await until(() => only(a).state === 'paused');
  await new Promise((r) => setTimeout(r, 30));
  const at = only(b).offset;
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(only(b).offset, at);
  assert.ok(at < data.length);
  await b.setPaused(only(b).key, false);
  await until(() => files.length === 1);
  assert.ok(files[0].blob.equals(data));
});

test('cancelling one transfer leaves the others running', async () => {
  const { a, files } = pair();
  const first = await a.queue(make(2 * 1024 * 1024, 'x').file, null, ['b']);
  const keep = make(300000, 'y');
  await a.queue(keep.file, null, ['b']);
  await a.cancel(first[0].key);
  await until(() => files.length === 1);
  assert.strictEqual(files[0].name, 'y');
  assert.ok(files[0].blob.equals(keep.data));
});

test('a corrupted transfer is detected and retried automatically', async () => {
  const { a, net, files } = pair();
  net.corrupt = 1;
  const { data, file } = make(500000);
  await a.queue(file, null, ['b']);
  await until(() => only(a).state === 'done');
  assert.ok(files[0].blob.equals(data));
});

test('a lost connection resumes from where it stopped', async () => {
  const { a, b, net, files } = pair();
  const { data, file } = make(80 * 1024 * 1024); // above the pre-hash limit
  await a.queue(file, null, ['b']);
  await until(() => only(b) && only(b).offset > 1024 * 1024);
  net.up = false;
  a.peerLost('b');
  b.peerLost('a');
  await new Promise((r) => setTimeout(r, 50));
  const resumedFrom = only(b).offset;
  assert.ok(resumedFrom > 0 && resumedFrom < data.length);
  net.up = true;
  a.peerReady('b');
  await until(() => files.length === 1);
  assert.ok(files[0].blob.equals(data));
});

test('higher priority transfers are sent first', async () => {
  const { a, b, files } = pair({ shouldAccept: () => false });
  await a.queue(make(1024 * 1024, 'low').file, null, ['b']);
  await a.queue(make(1024 * 1024, 'high').file, null, ['b']);
  await until(() => b.records.size === 2);
  a.prioritize([...a.records.values()][1].key);
  for (const r of a.records.values()) r.pausedByMe = true;
  for (const key of b.records.keys()) await b.accept(key);
  await until(() => [...a.records.values()].every((r) => r.state === 'paused'));
  for (const r of a.records.values()) { r.pausedByMe = false; r.state = 'active'; }
  a.pump('b');
  await until(() => files.length === 2);
  assert.deepStrictEqual(files.map((f) => f.name), ['high', 'low']);
});

test('offers from peers without send permission are refused', async () => {
  const { a } = pair({ maySend: () => false });
  await a.queue(make(10).file, null, ['b']);
  await until(() => only(a).state === 'rejected');
});
