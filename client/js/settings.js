/**
 * settings.js
 * -----------
 * Personal preferences, kept in this browser only (localStorage) and never
 * sent anywhere. Modules read with get(), write with set() and react to
 * changes with on().
 */
(function (root) {
  const KEY = 'droplink:settings';
  const DEFAULTS = {
    lang: '',
    accent: 'indigo',
    density: 'comfortable',
    textSize: 'normal',
    strict: false, // no third-party servers (STUN), no link details
    linkDetails: false,
    stripExif: false,
    reviewBeforeSend: false,
    cleanupOnLeave: false,
    offlineKeep: 600, // seconds queued files wait for someone who left; 0 = off
    volume: 0.5,
    events: {
      message: { sound: true, desktop: true },
      request: { sound: true, desktop: true },
      done: { sound: false, desktop: false },
      join: { sound: false, desktop: false },
      call: { sound: true, desktop: true },
    },
  };
  const listeners = new Map();

  function load() {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
      return { ...DEFAULTS, ...saved, events: { ...DEFAULTS.events, ...(saved.events || {}) } };
    } catch {
      return { ...DEFAULTS };
    }
  }

  let values = load();

  root.DropLinkSettings = {
    DEFAULTS,
    get: (name) => values[name],
    all: () => values,
    set(name, value) {
      values = { ...values, [name]: value };
      try {
        localStorage.setItem(KEY, JSON.stringify(values));
      } catch {
        /* storage full or disabled: keep the value for this page */
      }
      (listeners.get(name) || []).forEach((fn) => fn(value));
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    reset() {
      localStorage.removeItem(KEY);
      values = load();
    },
  };
})(window);
