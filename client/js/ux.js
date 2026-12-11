/**
 * ux.js
 * -----
 * Comfort features shared by both pages: accessible dialogs, the settings
 * panel, appearance, notifications and sounds, keyboard shortcuts, the
 * installable app (service worker) and the mobile tab bar.
 */
(function (root) {
  const settings = root.DropLinkSettings;
  const $ = (id) => document.getElementById(id);

  // ---- appearance --------------------------------------------------------------------
  function applyAppearance() {
    const html = document.documentElement;
    html.dataset.accent = settings.get('accent');
    html.dataset.density = settings.get('density');
    html.dataset.textSize = settings.get('textSize');
  }
  applyAppearance();
  ['accent', 'density', 'textSize'].forEach((name) => settings.on(name, applyAppearance));

  // ---- dialogs ---------------------------------------------------------------------------
  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  const stack = []; // { modal, returnTo }

  function openModal(id) {
    const modal = $(id);
    if (!modal || modal.classList.contains('is-open')) return;
    stack.push({ modal, returnTo: document.activeElement });
    modal.classList.add('is-open');
    modal.dispatchEvent(new CustomEvent('modal-open'));
    const first = modal.querySelector('[autofocus]') || modal.querySelector(FOCUSABLE);
    first?.focus();
  }

  function closeModal(modal = stack[stack.length - 1]?.modal) {
    if (!modal) return;
    const index = stack.findIndex((s) => s.modal === modal);
    modal.classList.remove('is-open');
    if (index >= 0) {
      const [{ returnTo }] = stack.splice(index, 1);
      returnTo?.focus?.();
    }
  }

  document.addEventListener('click', (e) => {
    const opener = e.target.closest('[data-open]');
    if (opener) openModal(opener.dataset.open);
    const closer = e.target.closest('[data-close]');
    if (closer) closeModal(closer.closest('.modal-overlay'));
    if (e.target.classList?.contains('modal-overlay') && e.target.dataset.dismiss !== 'no') closeModal(e.target);
  });

  // Keep Tab inside the open dialog.
  document.addEventListener('keydown', (e) => {
    const top = stack[stack.length - 1]?.modal;
    if (!top || e.key !== 'Tab') return;
    const items = Array.from(top.querySelectorAll(FOCUSABLE)).filter((n) => n.offsetParent !== null);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });

  // ---- settings form ---------------------------------------------------------------------
  function bindSettings() {
    document.querySelectorAll('[data-setting]').forEach((input) => {
      const name = input.dataset.setting;
      const value = settings.get(name);
      if (input.type === 'checkbox') input.checked = Boolean(value);
      else input.value = String(value);
      input.addEventListener('change', () => {
        const next = input.type === 'checkbox' ? input.checked : input.type === 'range' || /^\d+$/.test(input.value) ? Number(input.value) : input.value;
        settings.set(name, next);
      });
    });
    document.querySelectorAll('[data-event][data-channel]').forEach((box) => {
      const { event, channel } = box.dataset;
      box.checked = Boolean(settings.get('events')[event]?.[channel]);
      box.addEventListener('change', () => {
        const events = JSON.parse(JSON.stringify(settings.get('events')));
        events[event] = { ...events[event], [channel]: box.checked };
        settings.set('events', events);
        if (channel === 'desktop' && box.checked) askNotificationPermission();
      });
    });
    $('enableNotifyBtn')?.addEventListener('click', askNotificationPermission);
    $('testSoundBtn')?.addEventListener('click', () => beep('message', true));
    updatePermissionLabel();
  }

  // ---- notifications and sounds ---------------------------------------------------------
  function updatePermissionLabel() {
    const label = $('notifyPermission');
    if (!label) return;
    label.textContent = !('Notification' in root)
      ? 'This browser does not support desktop notifications.'
      : { granted: 'Desktop notifications are allowed.', denied: 'Desktop notifications are blocked in your browser settings.', default: 'Desktop notifications need your permission.' }[Notification.permission];
  }

  async function askNotificationPermission() {
    if (!('Notification' in root) || Notification.permission !== 'default') return updatePermissionLabel();
    await Notification.requestPermission().catch(() => {});
    updatePermissionLabel();
  }

  let audio = null;
  const TONES = { message: [660, 880], request: [520, 780, 1040], done: [880, 1320], join: [440, 660], call: [600, 600, 600] };

  function beep(event, force = false) {
    const volume = Number(settings.get('volume'));
    if (!volume && !force) return;
    try {
      audio = audio || new AudioContext();
      let t = audio.currentTime;
      (TONES[event] || TONES.message).forEach((freq) => {
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(Math.max(volume, 0.05) * 0.3, t + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.14);
        osc.connect(gain).connect(audio.destination);
        osc.start(t);
        osc.stop(t + 0.15);
        t += 0.12;
      });
    } catch {
      /* audio unavailable */
    }
  }

  /** event: message | request | done | join | call */
  function notify(event, title, body = '') {
    const prefs = settings.get('events')[event] || {};
    const away = document.hidden || !document.hasFocus();
    if (prefs.sound && away) beep(event);
    if (prefs.desktop && away && 'Notification' in root && Notification.permission === 'granted') {
      try {
        const note = new Notification(title, { body: String(body).slice(0, 120), tag: `droplink-${event}`, silent: true });
        note.onclick = () => {
          root.focus();
          note.close();
        };
      } catch {
        /* some platforms only allow notifications from a service worker */
      }
    }
  }

  // ---- keyboard shortcuts ------------------------------------------------------------------
  const SHORTCUTS = [
    ['?', 'Show keyboard shortcuts', null],
    ['/', 'Write a message', () => $('chatInput')?.focus()],
    ['Ctrl+K', 'Search messages', () => $('chatSearch')?.focus()],
    ['Alt+U', 'Choose files to send', () => $('pickFilesBtn')?.click()],
    ['Alt+Shift+U', 'Choose a folder to send', () => $('pickFolderBtn')?.click()],
    ['Alt+V', 'Record or stop a voice message', () => $('voiceBtn')?.click()],
    ['Alt+C', 'Start, join or leave the call', () => $('callBtn')?.click()],
    ['Alt+M', 'Mute or unmute', () => $('muteBtn')?.hidden === false && $('muteBtn').click()],
    ['Alt+S', 'Share or stop sharing your screen', () => $('shareBtn')?.click()],
    ['Alt+A', 'Accept all incoming files', () => $('acceptAllBtn')?.click()],
    ['Alt+P', 'Privacy dashboard', () => openModal('privacyModal')],
    ['Alt+N', 'Connection diagnostics', () => openModal('diagModal')],
    ['Alt+G', 'Settings', () => openModal('settingsModal')],
    ['Esc', 'Close dialog or cancel reply', null],
  ];

  function comboOf(e) {
    const key = e.code.startsWith('Key') ? e.code.slice(3) : e.key;
    return [e.ctrlKey || e.metaKey ? 'Ctrl' : '', e.altKey ? 'Alt' : '', e.shiftKey && key.length === 1 && /[A-Z]/.test(key) ? 'Shift' : '', key]
      .filter(Boolean)
      .join('+');
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && stack.length) return closeModal();
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
    const combo = comboOf(e);
    if (e.key === '?' && !typing) {
      e.preventDefault();
      return openModal('shortcutsModal');
    }
    if (e.key === '/' && !typing && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      return $('chatInput')?.focus();
    }
    const match = SHORTCUTS.find(([keys, , fn]) => fn && keys === combo && keys !== '/');
    if (!match || (typing && !combo.includes('Ctrl') && !combo.includes('Alt'))) return;
    e.preventDefault();
    match[2]();
  });

  function renderShortcuts() {
    const host = $('shortcutsList');
    if (!host) return;
    host.replaceChildren(
      ...SHORTCUTS.map(([keys, label]) => {
        const row = document.createElement('div');
        row.className = 'shortcut-row';
        const kbd = document.createElement('kbd');
        kbd.textContent = keys;
        const text = document.createElement('span');
        text.textContent = label;
        row.append(kbd, text);
        return row;
      })
    );
  }

  // ---- installable app ------------------------------------------------------------------------
  let installPrompt = null;
  root.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPrompt = e;
    const button = $('installBtn');
    if (button) button.hidden = false;
  });
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator) || !/^https:|^http:\/\/localhost|^http:\/\/127\./.test(location.href)) return;
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  // ---- mobile tabs -------------------------------------------------------------------------------
  function setTab(tab) {
    document.body.dataset.tab = tab;
    document.querySelectorAll('[data-tab-button]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tabButton === tab)));
  }

  function init() {
    bindSettings();
    renderShortcuts();
    registerServiceWorker();
    $('installBtn')?.addEventListener('click', async () => {
      if (!installPrompt) return;
      installPrompt.prompt();
      await installPrompt.userChoice.catch(() => {});
      installPrompt = null;
      $('installBtn').hidden = true;
    });
    document.querySelectorAll('[data-tab-button]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tabButton)));
    if (document.querySelector('[data-tab-button]')) setTab('files');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  root.DropLinkUX = { notify, beep, openModal, closeModal, setTab, SHORTCUTS };
})(window);
