/**
 * privacy.js
 * ----------
 * Optional scrubbing of outgoing files: neutral names, and photos re-encoded
 * so EXIF data (location, camera, timestamps) is left behind.
 */
(function (root) {
  const REENCODABLE = ['image/jpeg', 'image/png', 'image/webp'];
  let counter = 0;

  const extensionOf = (name) => {
    const match = /\.[a-z0-9]{1,8}$/i.exec(name);
    return match ? match[0].toLowerCase() : '';
  };

  const neutralName = (name) => `file-${++counter}${extensionOf(name)}`;

  async function stripImageMetadata(file) {
    if (!REENCODABLE.includes(file.type)) return file;
    const bitmap = await createImageBitmap(file); // applies EXIF rotation
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close();
    const blob = await canvas.convertToBlob({ type: file.type, quality: 0.92 });
    return new File([blob], file.name, { type: blob.type });
  }

  const latin1 = (bytes) => {
    let out = '';
    for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return out;
  };

  /**
   * Looks for embedded metadata in the first and last 128 KB of a file.
   * Returns plain-language findings, e.g. ['GPS location', 'camera details'].
   */
  async function detectMetadata(file) {
    const head = latin1(new Uint8Array(await file.slice(0, 131072).arrayBuffer()));
    const tail = file.size > 131072 ? latin1(new Uint8Array(await file.slice(-131072).arrayBuffer())) : '';
    const found = new Set();
    const name = file.name.toLowerCase();
    if (head.startsWith('\xff\xd8')) {
      if (head.includes('Exif\0\0')) {
        found.add('camera and date details (EXIF)');
        // GPS IFD pointer tag 0x8825, in either byte order.
        if (head.includes('\x88\x25\x00\x04') || head.includes('\x25\x88\x04\x00')) found.add('GPS location');
      }
      if (head.includes('http://ns.adobe.com/xap/1.0/')) found.add('editing history (XMP)');
    } else if (head.startsWith('\x89PNG')) {
      if (/tEXt|iTXt|zTXt/.test(head)) found.add('text notes');
      if (head.includes('eXIf')) found.add('camera details (EXIF)');
    } else if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') {
      if (head.includes('EXIF')) found.add('camera details (EXIF)');
      if (head.includes('XMP ')) found.add('editing history (XMP)');
    } else if (head.startsWith('%PDF')) {
      const text = head + tail;
      if (/\/Author\s*\(/.test(text)) found.add('author name');
      if (/\/(Creator|Producer)\s*\(/.test(text)) found.add('software used');
    } else if (head.startsWith('PK') && /\.(docx|xlsx|pptx|odt|ods|odp)$/.test(name)) {
      if (head.includes('docProps/core.xml') || head.includes('meta.xml') || tail.includes('docProps/core.xml')) found.add('author and edit history');
    } else if (/ftyp(heic|heix|mif1|qt|isom|mp4|M4V)/.test(head.slice(4, 12))) {
      found.add(/heic|heix|mif1/.test(head.slice(8, 12)) ? 'camera details, possibly location' : 'recording details, possibly location');
    }
    return Array.from(found);
  }

  /** Returns { file, path } safe to hand to the transfer layer. */
  async function scrub(file, path) {
    let clean = file;
    try {
      clean = await stripImageMetadata(file);
    } catch (err) {
      throw new Error(`Could not remove metadata from ${file.name}`);
    }
    return { file: new File([clean], neutralName(file.name), { type: clean.type }), path: null };
  }

  root.DropLinkPrivacy = { scrub, neutralName, stripImageMetadata, detectMetadata, REENCODABLE };
})(window);
