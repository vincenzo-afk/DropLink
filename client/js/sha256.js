/**
 * Streaming SHA-256. WebCrypto can only hash a whole buffer at once, which
 * would mean holding multi-gigabyte files in memory.
 */
(function (root) {
  const K = new Uint32Array(64);
  const H0 = new Uint32Array(8);
  for (let n = 2, found = 0; found < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) prime = false;
    if (!prime) continue;
    if (found < 8) H0[found] = (Math.sqrt(n) % 1) * 2 ** 32;
    K[found++] = (Math.cbrt(n) % 1) * 2 ** 32;
  }

  class Sha256 {
    constructor() {
      this.h = Uint32Array.from(H0);
      this.w = new Uint32Array(64);
      this.block = new Uint8Array(64);
      this.used = 0;
      this.length = 0;
    }

    update(bytes) {
      this.length += bytes.length;
      let i = 0;
      if (this.used) {
        i = Math.min(64 - this.used, bytes.length);
        this.block.set(bytes.subarray(0, i), this.used);
        this.used += i;
        if (this.used < 64) return this;
        this._compress(this.block, 0);
        this.used = 0;
      }
      for (; i + 64 <= bytes.length; i += 64) this._compress(bytes, i);
      this.block.set(bytes.subarray(i));
      this.used = bytes.length - i;
      return this;
    }

    _compress(b, o) {
      const { w, h } = this;
      for (let t = 0; t < 16; t++, o += 4) w[t] = (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
      for (let t = 16; t < 64; t++) {
        const x = w[t - 15];
        const y = w[t - 2];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
      }
      let [a, bb, c, d, e, f, g, hh] = h;
      for (let t = 0; t < 64; t++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const t1 = (hh + S1 + ((e & f) ^ (~e & g)) + K[t] + w[t]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const t2 = (S0 + ((a & bb) ^ (a & c) ^ (bb & c))) | 0;
        hh = g;
        g = f;
        f = e;
        e = (d + t1) | 0;
        d = c;
        c = bb;
        bb = a;
        a = (t1 + t2) | 0;
      }
      h[0] += a; h[1] += bb; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
    }

    /** Finishes the hash; the instance must not be updated afterwards. */
    hex() {
      const bits = this.length * 8;
      const pad = new Uint8Array(((this.used < 56 ? 56 : 120) - this.used) + 8);
      pad[0] = 0x80;
      const view = new DataView(pad.buffer);
      view.setUint32(pad.length - 8, Math.floor(bits / 2 ** 32));
      view.setUint32(pad.length - 4, bits >>> 0);
      this.update(pad);
      return Array.from(this.h, (v) => v.toString(16).padStart(8, '0')).join('');
    }
  }

  root.DropLinkSha256 = Sha256;
})(typeof window === 'undefined' ? globalThis : window);
