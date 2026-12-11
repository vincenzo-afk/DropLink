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

  root.DropLinkPrivacy = { scrub, neutralName };
})(window);
