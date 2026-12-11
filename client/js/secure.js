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
})(typeof window === 'undefined' ? globalThis : window);
