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
})(typeof window === 'undefined' ? globalThis : window);
