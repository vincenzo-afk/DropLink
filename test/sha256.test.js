const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
require('../client/js/sha256');

test('streaming SHA-256 matches Node for any chunking', () => {
  for (const size of [0, 1, 55, 56, 63, 64, 65, 1000, 100000]) {
    const data = crypto.randomBytes(size);
    for (const step of [1, 7, 64, 4096]) {
      if (step === 1 && size > 1000) continue;
      const hash = new globalThis.DropLinkSha256();
      for (let i = 0; i < size; i += step) hash.update(data.subarray(i, i + step));
      assert.strictEqual(hash.hex(), crypto.createHash('sha256').update(data).digest('hex'), `${size}/${step}`);
    }
  }
});
