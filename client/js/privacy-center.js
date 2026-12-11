/**
 * privacy-center.js
 * -----------------
 * The privacy dashboard: what leaves this browser and why, every network
 * request this page has made (anything not from this site is flagged as a
 * possible tracker), and an audit of what DropLink keeps on this device
 * (localStorage, sessionStorage, cookies, IndexedDB, temporary files and the
 * offline cache), with buttons to clear it. Also the session cleanup that
 * runs when you leave a room.
 */
(function (root) {
  const seen = new Map(); // origin -> { count, types:Set }
  const violations = [];

  // Start watching before anything else loads (this script is loaded early).
  try {
    new PerformanceObserver((list) => list.getEntries().forEach(record)).observe({ type: 'resource', buffered: true });
  } catch {
    /* very old browser: the audit below still reads performance entries */
  }
  document.addEventListener('securitypolicyviolation', (e) => {
    violations.push({ directive: e.effectiveDirective, blocked: e.blockedURI || 'inline' });
  });

  function record(entry) {
    let origin;
    try {
      origin = new URL(entry.name).origin;
    } catch {
      return;
    }
    if (origin === 'null' || entry.name.startsWith('blob:') || entry.name.startsWith('data:')) return;
    const item = seen.get(origin) || { count: 0, types: new Set() };
    item.count++;
    item.types.add(entry.initiatorType);
    seen.set(origin, item);
  }

  /** Origins other than this site that the page contacted (expected: none). */
  function thirdParties() {
    performance.getEntriesByType('resource').forEach((e) => {
      if (!seen.size) record(e);
    });
    return Array.from(seen.entries()).filter(([origin]) => origin !== location.origin);
  }

  const bytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

  // Each tab streams large incoming files into its own folder, so leaving a room
  // in one tab never deletes files another tab is still receiving or holding.
  const TAB_FOLDER = `${Date.now()}-${Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('')}`;

  async function tempDirectory() {
    try {
      const rootDir = await navigator.storage.getDirectory();
      return await rootDir.getDirectoryHandle('droplink-tmp');
    } catch {
      return null;
    }
  }

  /** Everything DropLink stores on this device. */
  async function storageAudit() {
    const keys = (store) => {
      const out = [];
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        out.push({ key, size: (store.getItem(key) || '').length });
      }
      return out;
    };
    const audit = {
      local: keys(localStorage),
      session: keys(sessionStorage),
      cookies: document.cookie ? document.cookie.split(';').length : 0,
      databases: [],
      tempFiles: 0,
      tempBytes: 0,
      caches: [],
      serviceWorker: false,
      estimate: null,
    };
    try {
      audit.databases = ((await indexedDB.databases?.()) || []).map((d) => d.name);
    } catch {
      /* not supported */
    }
    const dir = await tempDirectory();
    // Temporary files sit in one folder per tab.
    const walk = async (folder) => {
      for await (const handle of folder.values()) {
        if (handle.kind === 'directory') {
          await walk(handle);
          continue;
        }
        audit.tempFiles++;
        try {
          audit.tempBytes += (await handle.getFile()).size;
        } catch {
          /* in use */
        }
      }
    };
    if (dir) await walk(dir).catch(() => {});
    try {
      audit.caches = await caches.keys();
    } catch {
      /* no Cache Storage */
    }
    audit.serviceWorker = Boolean(await navigator.serviceWorker?.getRegistration?.().catch(() => null));
    audit.estimate = await navigator.storage?.estimate?.().catch(() => null);
    return audit;
  }

  /** Remove temporary files: this tab's only, or with `allTabs` every tab's. */
  async function clearTempFiles({ allTabs = false } = {}) {
    try {
      const rootDir = await navigator.storage.getDirectory();
      if (allTabs) await rootDir.removeEntry('droplink-tmp', { recursive: true });
      else await (await rootDir.getDirectoryHandle('droplink-tmp')).removeEntry(TAB_FOLDER, { recursive: true });
    } catch {
      /* nothing there */
    }
  }

  /**
   * Run when leaving a room. Always drops session data and temporary files;
   * with `everything`, also forgets saved name and settings.
   */
  async function cleanup({ everything = false } = {}) {
    Object.keys(sessionStorage).filter((k) => k.startsWith('droplink:')).forEach((k) => sessionStorage.removeItem(k));
    await clearTempFiles();
    if (everything) Object.keys(localStorage).filter((k) => k.startsWith('droplink:')).forEach((k) => localStorage.removeItem(k));
  }

  // ---- dashboard -------------------------------------------------------------------
  function section(title) {
    const box = document.createElement('section');
    box.className = 'privacy-section';
    const h = document.createElement('h4');
    h.textContent = title;
    box.append(h);
    return box;
  }

  function list(items) {
    const ul = document.createElement('ul');
    items.forEach((text) => {
      const li = document.createElement('li');
      if (typeof text === 'string') li.textContent = text;
      else li.append(...text);
      ul.append(li);
    });
    return ul;
  }

  function action(label, fn) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn--ghost btn--small';
    b.textContent = label;
    b.addEventListener('click', async () => {
      await fn();
      render();
    });
    return b;
  }

  function hostOf(url) {
    return String(url).replace(/^(stun|turns?):/, '').split(/[:?]/)[0];
  }

  async function render() {
    const body = document.getElementById('privacyBody');
    if (!body) return;
    const settings = root.DropLinkSettings;
    const ice = root.DropLinkWebRTC?.WebRTCManager.iceServers || [];
    const stun = ice.filter((s) => [].concat(s.urls).some((u) => u.startsWith('stun:'))).flatMap((s) => [].concat(s.urls).map(hostOf));
    const turn = ice.filter((s) => s.username).flatMap((s) => [].concat(s.urls).map(hostOf));

    const leaves = section('What leaves this browser');
    leaves.append(
      list([
        `${location.host} (signaling): room code, random device id, invitation ticket and connection details, which include your IP addresses. Never names, messages, files, passwords or the invitation secret.`,
        stun.length
          ? `STUN servers (${Array.from(new Set(stun)).join(', ')}): your public IP address and port, so others can reach you.`
          : 'STUN servers: none contacted (strict privacy mode or none configured).',
        turn.length
          ? `Relay (${Array.from(new Set(turn)).join(', ')}): encrypted traffic when no direct path exists, and your IP address.`
          : 'Relay (TURN): none configured.',
        'People in the room: your display name and IP address, plus the messages, files and calls you send them, all end-to-end encrypted.',
        settings?.get('linkDetails') && !settings?.get('strict')
          ? 'Link details: built from the address itself on your device. Nothing is fetched.'
          : 'Link details: off.',
        'Analytics, advertising and tracking: none. Fonts and libraries are served by this site.',
      ])
    );

    const network = section('Network requests on this page');
    const others = thirdParties();
    network.append(
      list([
        `${location.origin}: ${seen.get(location.origin)?.count || 0} requests (this site).`,
        ...(others.length
          ? others.map(([origin, info]) => `Unexpected third party: ${origin} (${info.count} requests: ${Array.from(info.types).join(', ')})`)
          : ['No third-party scripts, fonts, images or trackers were requested.']),
        violations.length ? `Blocked by the Content Security Policy: ${violations.length} attempt(s).` : 'No Content Security Policy violations.',
      ])
    );
    network.dataset.thirdParties = String(others.length);

    const stored = section('Stored on this device');
    const audit = await storageAudit();
    stored.append(
      list([
        `localStorage: ${audit.local.map((k) => `${k.key} (${bytes(k.size)})`).join(', ') || 'empty'}`,
        `sessionStorage: ${audit.session.map((k) => k.key).join(', ') || 'empty'}`,
        `Cookies: ${audit.cookies}`,
        `IndexedDB: ${audit.databases.join(', ') || 'none'}`,
        `Temporary received files: ${audit.tempFiles} (${bytes(audit.tempBytes)})`,
        `Offline app cache: ${audit.caches.join(', ') || 'none'}${audit.serviceWorker ? ' (installed app support active)' : ''}`,
        audit.estimate ? `Browser storage used by this site: ${bytes(audit.estimate.usage || 0)}` : 'Storage estimate unavailable',
      ]),
      action('Clear temporary files (all tabs)', () => clearTempFiles({ allTabs: true })),
      action('Forget saved name and settings', () => cleanup({ everything: true })),
      action('Clear offline cache', async () => Promise.all((await caches.keys()).map((k) => caches.delete(k))))
    );

    body.replaceChildren(leaves, network, stored);
  }

  root.DropLinkPrivacyCenter = { render, cleanup, storageAudit, thirdParties, violations, clearTempFiles, TAB_FOLDER };
})(window);
