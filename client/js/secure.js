/**
 * secure.js
 * ---------
 * DropLink's cryptography. Everything here runs in the browser; none of the
 * secrets below are ever sent to the server.
 */
(function (root) {
  const subtle = root.crypto.subtle;
  const encoder = new TextEncoder();
  const Secure = (root.DropLinkSecure = {});

  const concat = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let offset = 0;
    for (const part of parts) {
      out.set(new Uint8Array(part.buffer || part, part.byteOffset || 0, part.byteLength), offset);
      offset += part.byteLength;
    }
    return out;
  };

  const toBase64Url = (bytes) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  const fromBase64Url = (text) =>
    Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

  /** 128-bit invitation secret. It only ever travels in the link fragment. */
  const createSecret = () => toBase64Url(root.crypto.getRandomValues(new Uint8Array(16)));

  Object.assign(Secure, { concat, toBase64Url, fromBase64Url, createSecret });

  // ---- Room authentication key (invite secret + optional password) --------
  const PASSWORD_ITERATIONS = 310000;

  /**
   * The key that proves "I was invited". With a password set, knowing the
   * link is not enough: the password is stretched and mixed in.
   */
  async function deriveRoomAuthKey(secret, password = '') {
    const base = await subtle.importKey('raw', concat(fromBase64Url(secret), encoder.encode(password)), 'PBKDF2', false, ['deriveKey']);
    return subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', iterations: PASSWORD_ITERATIONS, salt: encoder.encode('droplink-auth-v2') },
      base,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign', 'verify']
    );
  }

  Object.assign(Secure, { deriveRoomAuthKey });

  // ---- Ephemeral key agreement (forward secrecy) ---------------------------
  const CURVE = { name: 'ECDH', namedCurve: 'P-256' };

  /** A fresh key pair for one session or one rotation; never stored. */
  async function createEphemeral() {
    const pair = await subtle.generateKey(CURVE, false, ['deriveBits']);
    return { privateKey: pair.privateKey, publicRaw: new Uint8Array(await subtle.exportKey('raw', pair.publicKey)) };
  }

  /** Both peers derive the same AES key; `context` binds it to this pair. */
  async function deriveSessionKey(privateKey, peerPublicRaw, context) {
    const peerKey = await subtle.importKey('raw', peerPublicRaw, CURVE, false, []);
    const shared = await subtle.deriveBits({ name: 'ECDH', public: peerKey }, privateKey, 256);
    const base = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    return subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('droplink-session-v2'), info: encoder.encode(context) },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  Object.assign(Secure, { createEphemeral, deriveSessionKey });

  // ---- Authenticated handshake ---------------------------------------------
  const SIGNING = { name: 'ECDSA', namedCurve: 'P-256' };

  async function createIdentity() {
    const pair = await subtle.generateKey(SIGNING, false, ['sign', 'verify']);
    return { privateKey: pair.privateKey, publicRaw: new Uint8Array(await subtle.exportKey('raw', pair.publicKey)) };
  }

  const transcript = (from, to, identityRaw, ephemeralRaw) =>
    concat(encoder.encode(`droplink-hello|${from}|${to}|`), identityRaw, ephemeralRaw);

  /**
   * HMAC proves the sender holds the invite secret (and password), so a
   * server that tampers with the WebRTC handshake cannot impersonate anyone.
   * The signature proves ownership of the identity key.
   */
  async function createHello({ authKey, identity, ephemeral, from, to }) {
    const data = transcript(from, to, identity.publicRaw, ephemeral.publicRaw);
    return {
      type: 'hello',
      identity: toBase64Url(identity.publicRaw),
      ephemeral: toBase64Url(ephemeral.publicRaw),
      mac: toBase64Url(await subtle.sign('HMAC', authKey, data)),
      signature: toBase64Url(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, identity.privateKey, data)),
    };
  }

  async function verifyHello({ authKey, hello, from, to }) {
    const identityRaw = fromBase64Url(hello.identity);
    const ephemeralRaw = fromBase64Url(hello.ephemeral);
    const data = transcript(from, to, identityRaw, ephemeralRaw);
    if (!(await subtle.verify('HMAC', authKey, fromBase64Url(hello.mac), data))) return null;
    const key = await subtle.importKey('raw', identityRaw, SIGNING, false, ['verify']);
    const signed = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, fromBase64Url(hello.signature), data);
    return signed ? { identityRaw, ephemeralRaw } : null;
  }

  Object.assign(Secure, { createIdentity, createHello, verifyHello });

  // ---- Peer verification ----------------------------------------------------
  /** Same 20 digits on both screens means nobody is in the middle. */
  async function safetyNumber(identityA, identityB) {
    const [first, second] = [identityA, identityB].sort((a, b) => toBase64Url(a).localeCompare(toBase64Url(b)));
    const digest = new Uint8Array(await subtle.digest('SHA-256', concat(first, second)));
    const groups = [];
    for (let i = 0; i < 4; i++) {
      const n = new DataView(digest.buffer).getUint32(i * 4);
      groups.push(String(n % 100000).padStart(5, '0'));
    }
    return groups.join(' ');
  }

  Object.assign(Secure, { safetyNumber });

  // ---- Encrypted frames ------------------------------------------------------
  // [ key epoch (1) | IV (12) | AES-GCM( kind (1) | body ) ]
  const KIND_JSON = 0;
  const KIND_BYTES = 1;

  async function seal(key, epoch, message) {
    const isBytes = ArrayBuffer.isView(message) || message instanceof ArrayBuffer;
    const body = isBytes ? message : encoder.encode(JSON.stringify(message));
    const iv = root.crypto.getRandomValues(new Uint8Array(12));
    const header = new Uint8Array([epoch]);
    const plain = concat(new Uint8Array([isBytes ? KIND_BYTES : KIND_JSON]), body);
    const cipher = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: header }, key, plain);
    return concat(header, iv, new Uint8Array(cipher)).buffer;
  }

  /** `keys` maps epoch -> key, so frames in flight survive a rotation. */
  async function open(keys, frame) {
    const bytes = new Uint8Array(frame);
    const key = keys.get(bytes[0]);
    if (!key) throw new Error('unknown key epoch');
    const plain = new Uint8Array(
      await subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(1, 13), additionalData: bytes.subarray(0, 1) }, key, bytes.subarray(13))
    );
    const body = plain.subarray(1);
    return plain[0] === KIND_BYTES ? { bytes: body } : { json: JSON.parse(new TextDecoder().decode(body)) };
  }

  Object.assign(Secure, { seal, open });

  // ---- Sealed introduction (shown to the owner when approving a device) -----
  // Readable only with the invite secret, so the relaying server learns nothing.
  async function introKey(secret) {
    const base = await subtle.importKey('raw', fromBase64Url(secret), 'HKDF', false, ['deriveKey']);
    return subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('droplink-intro-v2'), info: new Uint8Array() },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  const sealIntro = async (secret, intro) => toBase64Url(await seal(await introKey(secret), 0, intro));
  const openIntro = async (secret, text) => (await open(new Map([[0, await introKey(secret)]]), fromBase64Url(text))).json;

  Object.assign(Secure, { sealIntro, openIntro });
})(typeof window === 'undefined' ? globalThis : window);
