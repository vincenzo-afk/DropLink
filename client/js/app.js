/**
 * app.js
 * ------
 * Logic for the landing page (index.html) only. Its whole job is to
 * collect a username + intent (create or join) and hand off to
 * room.html, which owns the actual WebSocket connection and room
 * lifecycle. Keeping the socket handshake on one page avoids the mess
 * of trying to carry a live WebSocket across a navigation.
 */

(function () {
  const USERNAME_KEY = 'droplink:username';
  const THEME_KEY = 'droplink:theme';

  function generateGuestName() {
    return `Guest-${Math.floor(1000 + Math.random() * 9000)}`;
  }

  function getStoredUsername() {
    return localStorage.getItem(USERNAME_KEY) || '';
  }

  function storeUsername(name) {
    if (name) localStorage.setItem(USERNAME_KEY, name);
  }

  function applyStoredTheme() {
    const theme = localStorage.getItem(THEME_KEY) || 'dark';
    document.documentElement.setAttribute('data-theme', theme);
    return theme;
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || 'dark';
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem(THEME_KEY, next);
  }

  function resolveUsername(inputEl) {
    const typed = inputEl && inputEl.value.trim();
    const name = typed || getStoredUsername() || generateGuestName();
    storeUsername(name);
    return name;
  }

  function showError(el, message) {
    if (!el) return;
    el.textContent = message;
    el.classList.toggle('is-visible', Boolean(message));
  }

  document.addEventListener('DOMContentLoaded', () => {
    applyStoredTheme();

    const themeToggle = document.getElementById('themeToggle');
    if (themeToggle) themeToggle.addEventListener('click', toggleTheme);

    const usernameInput = document.getElementById('usernameInput');
    if (usernameInput) usernameInput.value = getStoredUsername();

    // A form submit, so Enter in the name field creates a room too.
    const startForm = document.getElementById('startForm');
    const passwordInput = document.getElementById('passwordInput');
    if (startForm) {
      startForm.addEventListener('submit', (e) => {
        e.preventDefault();
        resolveUsername(usernameInput);
        // Handed to the room page through tab storage, never through the URL.
        sessionStorage.removeItem('droplink:session');
        sessionStorage.setItem('droplink:new-password', passwordInput.value);
        window.location.href = 'room.html#create';
      });
    }

    const joinForm = document.getElementById('joinRoomForm');
    const joinLinkInput = document.getElementById('joinLinkInput');
    const joinError = document.getElementById('joinError');
    const joinModal = document.getElementById('joinModal');
    const joinRoomBtn = document.getElementById('joinRoomBtn');
    const joinModalClose = document.getElementById('joinModalClose');

    if (joinRoomBtn && joinModal) {
      joinRoomBtn.addEventListener('click', () => {
        // Clear any stale error from a previous attempt before showing
        // the modal again (prevents an old validation message carrying
        // over into a fresh join attempt).
        showError(joinError, '');
        if (joinLinkInput) joinLinkInput.value = '';
        joinModal.classList.add('is-open');
        if (joinLinkInput) joinLinkInput.focus();
      });
    }
    if (joinModalClose && joinModal) {
      joinModalClose.addEventListener('click', () => joinModal.classList.remove('is-open'));
    }
    // Escape closes the modal so it can be dismissed from the keyboard.
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && joinModal && joinModal.classList.contains('is-open')) {
        joinModal.classList.remove('is-open');
      }
    });
    if (joinModal) {
      joinModal.addEventListener('click', (e) => {
        if (e.target === joinModal) joinModal.classList.remove('is-open');
      });
    }

    if (joinForm) {
      joinForm.addEventListener('submit', (e) => {
        e.preventDefault();
        // The secret lives after '#', which browsers never send to a server.
        const hash = (joinLinkInput.value.trim().split('#')[1] || '');
        const invite = new URLSearchParams(hash);
        if (!invite.get('r') || !invite.get('k') || !invite.get('t')) {
          showError(joinError, 'That is not a complete DropLink invitation link.');
          return;
        }
        showError(joinError, '');
        resolveUsername(usernameInput);
        sessionStorage.removeItem('droplink:session');
        window.location.href = `room.html#${hash}`;
      });
    }
  });
})();
