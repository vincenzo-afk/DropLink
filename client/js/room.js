/**
 * room.js
 * -------
 * Orchestrates everything on room.html: opens the signaling WebSocket,
 * creates/joins the room, wires up the WebRTC mesh, and drives every
 * piece of room UI (room code, QR, user list, drag & drop, progress
 * bars, chat, folder reconstruction, theme, connection status).
 */

(function () {
  const THEME_KEY = 'droplink:theme';
  const SESSION_KEY = 'droplink:session';
  const MAX_USERNAME_LENGTH = 32;
  const username =
    (localStorage.getItem('droplink:username') || '').trim().slice(0, MAX_USERNAME_LENGTH) ||
    `Guest-${Math.floor(1000 + Math.random() * 9000)}`;

  // ---- DOM refs ---------------------------------------------------------
  const el = {
    roomCode: document.getElementById('roomCodeValue'),
    qr: document.getElementById('qrCode'),
    qrDownload: document.getElementById('qrDownloadBtn'),
    userList: document.getElementById('userList'),
    userCount: document.getElementById('userCount'),
    statusDot: document.getElementById('statusDot'),
    statusText: document.getElementById('statusText'),
    dropZone: document.getElementById('dropZone'),
    fileInput: document.getElementById('fileInput'),
    folderInput: document.getElementById('folderInput'),
    transferList: document.getElementById('transferList'),
    receivedList: document.getElementById('receivedList'),
    chatMessages: document.getElementById('chatMessages'),
    chatForm: document.getElementById('chatForm'),
    chatInput: document.getElementById('chatInput'),
    themeToggle: document.getElementById('themeToggle'),
    toastHost: document.getElementById('toastHost'),
    leaveBtn: document.getElementById('leaveRoomBtn'),
  };

  // ---- Theme --------------------------------------------------------------
  document.documentElement.setAttribute('data-theme', localStorage.getItem(THEME_KEY) || 'dark');
  if (el.themeToggle) {
    el.themeToggle.addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem(THEME_KEY, next);
    });
  }

  // ---- Toasts ---------------------------------------------------------
  function toast(message, type = 'info') {
    if (!el.toastHost) return;
    const node = document.createElement('div');
    node.className = `toast toast--${type}`;
    node.textContent = message;
    el.toastHost.appendChild(node);
    requestAnimationFrame(() => node.classList.add('is-visible'));
    setTimeout(() => {
      node.classList.remove('is-visible');
      setTimeout(() => node.remove(), 300);
    }, 4000);
  }

  // ---- State ------------------------------------------------------------
  let socket = null;
  let webrtcManager = null;
  let credentials = null; // { authKey, identity }: memory only
  let reconnectDelay = 500;
  let leaving = false;
  let session = null; // { roomCode, secret, ticket, password, userId, token }
  let ownerId = null;
  let invite = null; // latest invitation issued to the owner
  let copyWhenReady = false;
  let resumingPage = false; // true on the first resume after a reload
  let joined = false;
  const roomMembers = new Map(); // userId -> display name
  const peerConnState = new Map();
  const safetyNumbers = new Map();
  const verified = new Set();
  const openSafety = new Set();
  const folderBuckets = new Map();
  const objectUrls = [];
  const $ = (id) => document.getElementById(id);

  function setConnectionStatus(state, text) {
    if (!el.statusDot) return;
    el.statusDot.className = `status-dot status-dot--${state}`;
    el.statusText.textContent = text;
  }

  // ---- Bootstrap ----------------------------------------------------------
  function readSession() {
    try {
      return JSON.parse(sessionStorage.getItem(SESSION_KEY));
    } catch (err) {
      return null;
    }
  }

  // The password is deliberately not stored: a reload asks for it again.
  function saveSession() {
    const { roomCode, secret, userId, token, protectedRoom } = session;
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ roomCode, secret, userId, token, protectedRoom }));
  }

  function askPassword(text) {
    $('gateText').textContent = text;
    $('gate').classList.add('is-open');
    $('gatePassword').focus();
    return new Promise((resolve) => {
      $('gateForm').addEventListener(
        'submit',
        (e) => {
          e.preventDefault();
          $('gate').classList.remove('is-open');
          resolve($('gatePassword').value);
        },
        { once: true }
      );
    });
  }

  async function start() {
    const hash = window.location.hash.slice(1);
    const link = new URLSearchParams(hash);
    // Scrub the secret from the address bar and history straight away.
    history.replaceState(null, '', window.location.pathname);

    if (hash === 'create') {
      const password = sessionStorage.getItem('droplink:new-password') || '';
      sessionStorage.removeItem('droplink:new-password');
      session = { secret: window.DropLinkSecure.createSecret(), password, protectedRoom: Boolean(password) };
    } else if (link.get('k')) {
      session = {
        roomCode: link.get('r'),
        secret: link.get('k'),
        ticket: link.get('t'),
        protectedRoom: link.get('p') === '1',
      };
    } else {
      session = readSession();
      resumingPage = Boolean(session);
    }
    if (!session) return window.location.replace('index.html');

    if (session.protectedRoom && session.password === undefined) {
      session.password = await askPassword('This room is protected. Enter the password you were given.');
    }
    credentials = {
      authKey: await window.DropLinkSecure.deriveRoomAuthKey(session.secret, session.password || ''),
      identity: await window.DropLinkSecure.createIdentity(),
    };
    connect();
  }

  function transmit(message) {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  function connect() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${protocol}//${window.location.host}/ws`);
    setConnectionStatus('connecting', 'Connecting…');

    socket.addEventListener('open', async () => {
      reconnectDelay = 500;
      if (session.token) {
        const { roomCode, userId, token } = session;
        transmit({ type: 'resume', roomCode, userId, token, fresh: resumingPage });
      } else if (session.ticket) {
        const intro = await window.DropLinkSecure.sealIntro(session.secret, { name: username });
        transmit({ type: 'join-room', roomCode: session.roomCode, ticket: session.ticket, intro });
      } else {
        transmit({ type: 'create-room' });
      }
    });

    let queue = Promise.resolve();
    socket.addEventListener('message', (event) => {
      queue = queue
        .then(() => handleServerMessage(JSON.parse(event.data)))
        .catch((err) => console.error('DropLink:', err));
    });

    socket.addEventListener('close', () => {
      if (leaving) return;
      setConnectionStatus('connecting', 'Reconnecting…');
      setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 10000);
    });
  }

  function enterRoom(msg) {
    setConnectionStatus('connected', 'Connected');
    $('roomCodeValue').textContent = session.roomCode;
    if (!webrtcManager) {
      webrtcManager = new window.DropLinkWebRTC.WebRTCManager(socket, session.userId, username, credentials);
      wireWebrtcEvents();
    }
    webrtcManager.socket = socket;
    roomMembers.set(session.userId, `${username} (you)`);
    if (msg.policy) applyPolicy(msg.policy);
    setOwner(msg.owner);
    joined = true;
  }

  /** The newcomer (or reloaded page) initiates links to everyone present. */
  function connectTo(peers) {
    peers.forEach((peerId) => {
      if (webrtcManager.peers.has(peerId)) return;
      roomMembers.set(peerId, 'Connecting…');
      peerConnState.set(peerId, 'connecting');
      webrtcManager.connectToPeer(peerId, 'Connecting…', true);
    });
    renderUserList();
  }

  function forgetPeer(peerId) {
    if (webrtcManager) webrtcManager.closePeer(peerId);
    roomMembers.delete(peerId);
    peerConnState.delete(peerId);
    safetyNumbers.delete(peerId);
    verified.delete(peerId);
    renderUserList();
  }

  /** Drop every secret and file held by this tab, then go home. */
  function wipeAndExit() {
    leaving = true;
    sessionStorage.removeItem(SESSION_KEY);
    if (webrtcManager) webrtcManager.closeAll();
    objectUrls.splice(0).forEach((url) => URL.revokeObjectURL(url));
    receivedFiles.length = 0;
    folderBuckets.clear();
    credentials = null;
    session = {}; // late events during navigation must not throw
    window.location.href = 'index.html';
  }

  async function handleServerMessage(msg) {
    switch (msg.type) {
      case 'room-created':
      case 'room-joined': {
        Object.assign(session, { roomCode: msg.roomCode, userId: msg.userId, token: msg.token, ticket: undefined });
        saveSession();
        enterRoom(msg);
        connectTo(msg.peers);
        if (msg.type === 'room-created') {
          requestInvite();
          toast('Room created. Share an invitation link or QR code.', 'success');
        }
        break;
      }

      case 'waiting-approval':
        Object.assign(session, { roomCode: msg.roomCode, userId: msg.userId, token: msg.token, ticket: undefined });
        saveSession();
        $('roomCodeValue').textContent = msg.roomCode;
        setConnectionStatus('connecting', `Waiting for approval (device ${msg.userId.slice(0, 4)})`);
        break;

      case 'approved':
        enterRoom(msg);
        connectTo(msg.peers);
        toast('The owner let you in', 'success');
        break;

      case 'denied':
        toast('The owner declined your request.', 'error');
        setTimeout(wipeAndExit, 1800);
        break;

      case 'resumed': {
        enterRoom(msg);
        const present = new Set(msg.peers);
        Array.from(roomMembers.keys())
          .filter((id) => id !== session.userId && !present.has(id))
          .forEach(forgetPeer);
        connectTo(msg.peers);
        (msg.requests || []).forEach(showJoinRequest);
        if (resumingPage && ownerId === session.userId) requestInvite();
        resumingPage = false;
        break;
      }

      case 'peer-joined':
        roomMembers.set(msg.userId, 'Connecting…');
        peerConnState.set(msg.userId, 'connecting');
        removeJoinRequest(msg.userId);
        renderUserList();
        break;

      case 'peer-reset':
        if (webrtcManager) webrtcManager.closePeer(msg.userId);
        peerConnState.set(msg.userId, 'connecting');
        renderUserList();
        break;

      case 'peer-left': {
        const name = roomMembers.get(msg.userId);
        forgetPeer(msg.userId);
        if (name) toast(`${name} left the room`, 'info');
        // Whoever left must not share keys with what comes next.
        if (webrtcManager) webrtcManager.rotateKeys();
        break;
      }

      case 'owner-changed':
        setOwner(msg.owner);
        if (msg.owner === session.userId) {
          requestInvite();
          toast('You are now the room owner', 'info');
        }
        break;

      case 'signal':
        if (webrtcManager) await webrtcManager.handleSignal(msg.from, msg.data);
        break;

      case 'invite':
        invite = msg;
        renderQrCode(inviteUrl());
        if (copyWhenReady) copyInvite();
        break;

      case 'policy':
        applyPolicy(msg.policy);
        break;

      case 'join-request':
        await showJoinRequest(msg);
        break;

      case 'request-withdrawn':
        removeJoinRequest(msg.userId);
        break;

      case 'room-destroyed':
        toast('The room was destroyed', 'error');
        leaving = true;
        setTimeout(wipeAndExit, 1200);
        break;

      case 'error': {
        if (msg.code === 'RESUME_FAILED') return wipeAndExit();
        toast(msg.message || 'Something went wrong.', 'error');
        if (!joined && ['ROOM_NOT_FOUND', 'INVITE_INVALID', 'ROOM_LOCKED', 'RATE_LIMITED'].includes(msg.code)) {
          leaving = true;
          setConnectionStatus('disconnected', msg.message);
          setTimeout(wipeAndExit, 2500);
        }
        break;
      }

      default:
        break;
    }
  }

  // ---- WebRTC event wiring ----------------------------------------------
  function wireWebrtcEvents() {
    webrtcManager.addEventListener('peer-status', (e) => {
      const { peerId, state } = e.detail;
      // 'connected' is only shown once the encrypted handshake completes.
      if (state === 'failed' || state === 'closed') peerConnState.set(peerId, 'disconnected');
      renderUserList();
    });

    webrtcManager.addEventListener('peer-connected', (e) => {
      const { peerId, username: name, safety } = e.detail;
      roomMembers.set(peerId, name);
      safetyNumbers.set(peerId, safety);
      verified.delete(peerId);
      peerConnState.set(peerId, 'connected');
      renderUserList();
      toast(`${name} connected securely`, 'success');
    });

    webrtcManager.addEventListener('peer-rekeyed', (e) => {
      document.body.dataset.keyEpoch = e.detail.epoch;
    });

    webrtcManager.addEventListener('peer-rejected', (e) => {
      peerConnState.set(e.detail.peerId, 'disconnected');
      roomMembers.set(e.detail.peerId, 'Unverified device');
      renderUserList();
      toast('A device failed verification (wrong password or invite). Nothing was shared with it.', 'error');
    });

    webrtcManager.addEventListener('peer-disconnected', (e) => {
      peerConnState.set(e.detail.peerId, 'disconnected');
      renderUserList();
    });

    webrtcManager.addEventListener('typing', (e) => showTyping(e.detail.username));

    webrtcManager.addEventListener('chat-message', (e) => {
      hideTyping();
      window.DropLinkChat.renderMessage(el.chatMessages, {
        username: e.detail.username,
        text: e.detail.text,
        timestamp: e.detail.timestamp,
        isLocal: false,
      });
    });

    webrtcManager.addEventListener('file-incoming', (e) => {
      ensureTransferRow(e.detail.transferId, {
        name: e.detail.name,
        size: e.detail.size,
        direction: 'receive',
        peerId: e.detail.peerId,
      });
    });

    webrtcManager.addEventListener('file-progress', (e) => {
      updateTransferRow(e.detail);
    });

    webrtcManager.addEventListener('file-complete', (e) => {
      completeTransferRow(e.detail.transferId);
      if (e.detail.folderPath) {
        addToFolderBucket(e.detail);
      } else {
        addReceivedFile(e.detail);
      }
      toast(`Received "${e.detail.name}"`, 'success');
    });
  }

  // ---- Invitations ----------------------------------------------------------
  function inviteUrl() {
    const parts = new URLSearchParams({ r: session.roomCode, k: session.secret, t: invite.ticket });
    if (session.protectedRoom) parts.set('p', '1');
    return `${window.location.origin}/room.html#${parts}`;
  }

  function requestInvite() {
    transmit({ type: 'create-invite', ttlSeconds: Number($('inviteTtl').value), once: $('inviteOnce').checked });
  }

  function renderQrCode(url) {
    if (!el.qr || typeof QRCode === 'undefined') return;
    el.qr.replaceChildren();
    el.qr.dataset.invite = url;
    // eslint-disable-next-line no-new
    new QRCode(el.qr, {
      text: url,
      width: 176,
      height: 176,
      colorDark: '#0b0e1a',
      colorLight: '#ffffff',
      correctLevel: QRCode.CorrectLevel.L,
    });
  }

  let clipboardTimer = null;
  async function copyInvite() {
    copyWhenReady = false;
    try {
      await navigator.clipboard.writeText(inviteUrl());
    } catch (err) {
      return toast('Could not copy. Use the QR code instead.', 'error');
    }
    clearTimeout(clipboardTimer);
    const clear = $('clipboardToggle').checked;
    if (clear) clipboardTimer = setTimeout(() => navigator.clipboard.writeText('').catch(() => {}), 60000);
    toast(`Invitation copied${clear ? '. Clipboard clears in 60s' : ''}`, 'success');
  }

  $('copyLinkBtn').addEventListener('click', () => {
    if (invite && invite.expiresAt > Date.now() && !invite.once) return copyInvite();
    copyWhenReady = true; // one-time and expired links are replaced first
    requestInvite();
  });
  $('newInviteBtn').addEventListener('click', requestInvite);
  $('inviteTtl').addEventListener('change', requestInvite);
  $('inviteOnce').addEventListener('change', requestInvite);

  el.qrDownload.addEventListener('click', () => {
    const canvas = el.qr.querySelector('canvas');
    if (!canvas) return toast('QR code not ready yet.', 'error');
    const link = document.createElement('a');
    link.download = `droplink-${session.roomCode}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
  });

  // ---- Owner controls -------------------------------------------------------
  function setOwner(id) {
    ownerId = id;
    $('ownerPanel').hidden = id !== session.userId;
    renderUserList();
  }

  function applyPolicy({ locked, approval }) {
    $('lockToggle').checked = locked;
    $('approvalToggle').checked = approval;
  }

  $('lockToggle').addEventListener('change', (e) => transmit({ type: 'set-policy', locked: e.target.checked }));
  $('approvalToggle').addEventListener('change', (e) => transmit({ type: 'set-policy', approval: e.target.checked }));
  $('rotateBtn').addEventListener('click', () => {
    if (!webrtcManager || !webrtcManager.getConnectedCount()) return toast('No one to rotate keys with yet.', 'info');
    webrtcManager.rotateKeys();
    toast('Encryption keys rotated', 'success');
  });
  $('destroyBtn').addEventListener('click', () => {
    if (window.confirm('Destroy this room for everyone? This cannot be undone.')) transmit({ type: 'destroy-room' });
  });

  function removeJoinRequest(userId) {
    const row = $(`request-${userId}`);
    if (row) row.remove();
  }

  async function showJoinRequest({ userId, intro }) {
    let name = 'Unknown device (cannot read its introduction)';
    try {
      name = String((await window.DropLinkSecure.openIntro(session.secret, intro)).name).slice(0, MAX_USERNAME_LENGTH);
    } catch (err) {
      /* keep the warning label */
    }
    removeJoinRequest(userId);
    const row = document.createElement('li');
    row.className = 'user-item';
    row.id = `request-${userId}`;
    const label = document.createElement('span');
    label.className = 'user-item__name';
    label.textContent = `${name} wants to join (device ${userId.slice(0, 4)})`;
    row.append(label);
    [['Approve', true], ['Deny', false]].forEach(([text, approve]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'link-btn';
      button.textContent = text;
      button.addEventListener('click', () => {
        transmit({ type: 'decide', userId, approve });
        removeJoinRequest(userId);
      });
      row.append(button);
    });
    $('requestList').append(row);
  }

  // ---- User list and peer verification ----------------------------------
  function renderUserList() {
    if (!el.userList) return;
    el.userList.replaceChildren();

    roomMembers.forEach((name, userId) => {
      const isSelf = userId === session.userId;
      const state = isSelf ? 'connected' : peerConnState.get(userId) || 'connecting';

      const li = document.createElement('li');
      li.className = 'user-item';
      li.innerHTML = `
        <span class="user-item__dot user-item__dot--${state}"></span>
        <span class="user-item__name">${escapeHtml(name)}${userId === ownerId ? ' · owner' : ''}</span>
      `;
      const safety = safetyNumbers.get(userId);
      if (safety && !isSelf) li.append(...verificationControls(userId, safety));
      el.userList.appendChild(li);
    });

    if (el.userCount) el.userCount.textContent = String(roomMembers.size);
  }

  function verificationControls(userId, safety) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = `link-btn verify-btn${verified.has(userId) ? ' is-verified' : ''}`;
    toggle.textContent = verified.has(userId) ? 'Verified' : 'Verify';
    toggle.addEventListener('click', () => {
      if (!openSafety.delete(userId)) openSafety.add(userId);
      renderUserList();
    });
    if (!openSafety.has(userId)) return [toggle];

    const panel = document.createElement('div');
    panel.className = 'safety';
    panel.innerHTML = `Compare this number with theirs over a call or in person:<code>${escapeHtml(safety)}</code>`;
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = 'link-btn';
    confirm.textContent = 'They match';
    confirm.addEventListener('click', () => {
      verified.add(userId);
      openSafety.delete(userId);
      renderUserList();
    });
    panel.append(confirm);
    return [toggle, panel];
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  // ---- File sending: drag & drop + pickers -------------------------------
  async function sendPathedFiles(items) {
    if (!webrtcManager || webrtcManager.getConnectedCount() === 0) {
      toast('No one is connected yet. Share an invitation first.', 'error');
      return;
    }
    for (const item of items) {
      let { file, path } = item;
      if ($('scrubToggle').checked) {
        try {
          ({ file, path } = await window.DropLinkPrivacy.scrub(file, path));
        } catch (err) {
          toast(`${err.message}. It was not sent.`, 'error');
          continue;
        }
      }
      const transferId = webrtcManager.sendFileToAll(file, path);
      ensureTransferRow(transferId, { name: path || file.name, size: file.size, direction: 'send' });
    }
  }

  // webkitRelativePath is set for folder picks, so ZIP reconstruction works.
  const sendFiles = (fileList) =>
    sendPathedFiles(Array.from(fileList, (file) => ({ file, path: file.webkitRelativePath || null })));
  const sendFolder = (fileList) =>
    sendPathedFiles(Array.from(fileList, (file) => ({ file, path: file.webkitRelativePath || file.name })));

  /** Recursively gather { file, path } from a FileSystemEntry. */
  async function collectEntry(entry, prefix, out) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      out.push({ file, path: prefix ? path : null });
      return;
    }
    const reader = entry.createReader();
    // readEntries returns results in batches; keep reading until empty.
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) await collectEntry(child, path, out);
    }
  }

  if (el.fileInput) {
    el.fileInput.addEventListener('change', (e) => {
      sendFiles(e.target.files);
      e.target.value = '';
    });
  }

  if (el.folderInput) {
    el.folderInput.addEventListener('change', (e) => {
      sendFolder(e.target.files);
      e.target.value = '';
    });
  }

  // Picker buttons sit inside the clickable drop zone: stop the bubble so the
  // zone doesn't also open the file dialog.
  [['pickFilesBtn', el.fileInput], ['pickFolderBtn', el.folderInput]].forEach(([id, input]) => {
    document.getElementById(id).addEventListener('click', (e) => {
      e.stopPropagation();
      input.click();
    });
  });
  [el.fileInput, el.folderInput].forEach((input) => input.addEventListener('click', (e) => e.stopPropagation()));

  // A file dropped outside the zone must not make the browser navigate away
  // (which would end the session), so the whole page accepts drops.
  if (el.dropZone) {
    ['dragenter', 'dragover'].forEach((evt) =>
      document.addEventListener(evt, (e) => {
        if (!e.dataTransfer || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        el.dropZone.classList.add('is-dragging');
      })
    );
    document.addEventListener('dragleave', (e) => {
      if (!e.relatedTarget) el.dropZone.classList.remove('is-dragging'); // left the window
    });
    document.addEventListener('drop', async (e) => {
      el.dropZone.classList.remove('is-dragging');
      const dt = e.dataTransfer;
      if (!dt || !dt.types.includes('Files')) return;
      e.preventDefault();
      // Dropped folders show up in dt.files as empty, path-less entries, so
      // walk the FileSystem entries instead. Entries must be grabbed
      // synchronously: dt.items is cleared once this handler yields.
      const entries = Array.from(dt.items || [])
        .map((item) => (item.kind === 'file' && item.webkitGetAsEntry ? item.webkitGetAsEntry() : null))
        .filter(Boolean);
      if (!entries.some((entry) => entry.isDirectory)) {
        if (dt.files.length) sendFiles(dt.files);
        return;
      }
      try {
        const collected = [];
        for (const entry of entries) await collectEntry(entry, '', collected);
        sendPathedFiles(collected);
      } catch (err) {
        toast('Could not read the dropped folder.', 'error');
      }
    });
    el.dropZone.addEventListener('click', () => el.fileInput && el.fileInput.click());
  }

  // ---- Transfer progress UI ---------------------------------------------
  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function formatSpeed(bps) {
    return `${formatBytes(bps)}/s`;
  }

  function ensureTransferRow(transferId, { name, size, direction }) {
    if (!el.transferList) return;
    if (document.getElementById(`transfer-${transferId}`)) return;

    const row = document.createElement('div');
    row.className = 'transfer-row';
    row.id = `transfer-${transferId}`;
    row.innerHTML = `
      <div class="transfer-row__info">
        <span class="transfer-row__icon">${direction === 'send' ? '↑' : '↓'}</span>
        <span class="transfer-row__name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
        <span class="transfer-row__stats">${formatBytes(size)}</span>
      </div>
      <div class="transfer-row__bar"><div class="transfer-row__fill"></div></div>
      <div class="transfer-row__meta">
        <span class="transfer-row__percent">0%</span>
        <span class="transfer-row__speed"></span>
      </div>
    `;
    el.transferList.prepend(row);
  }

  function updateTransferRow(detail) {
    const row = document.getElementById(`transfer-${detail.transferId}`);
    if (!row) return;
    const pct = detail.totalBytes ? Math.min(100, Math.round((detail.bytesTransferred / detail.totalBytes) * 100)) : 0;
    row.querySelector('.transfer-row__fill').style.width = `${pct}%`;
    row.querySelector('.transfer-row__percent').textContent = `${pct}%`;
    row.querySelector('.transfer-row__speed').textContent = formatSpeed(detail.speedBps);
  }

  function completeTransferRow(transferId) {
    const row = document.getElementById(`transfer-${transferId}`);
    if (!row) return;
    row.classList.add('transfer-row--done');
    row.querySelector('.transfer-row__percent').textContent = 'Done';
  }

  // ---- Received files -----------------------------------------------------
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function addReceivedFile({ name, blob, size }) {
    if (!el.receivedList) return;
    const item = document.createElement('div');
    item.className = 'received-item';
    item.innerHTML = `
      <span class="received-item__name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
      <span class="received-item__size">${formatBytes(size)}</span>
      <button type="button" class="btn btn--ghost btn--small">Download</button>
    `;
    item.querySelector('button').addEventListener('click', () => downloadBlob(blob, name));
    if (/^image\/(png|jpe?g|gif|webp|avif|bmp)$/i.test(blob.type)) {
      const thumb = document.createElement('img');
      thumb.className = 'received-item__thumb';
      thumb.alt = '';
      thumb.src = URL.createObjectURL(blob);
      objectUrls.push(thumb.src);
      item.prepend(thumb);
    }
    el.receivedList.prepend(item);
    receivedFiles.push({ name, blob });
    updateDownloadAll();
  }

  const receivedFiles = []; // { name, blob } in arrival order
  const downloadAllBtn = document.getElementById('downloadAllBtn');

  function updateDownloadAll() {
    downloadAllBtn.hidden = receivedFiles.length < 2;
  }

  /** Keep every file in an archive even when names collide. */
  function uniquePath(taken, path) {
    if (!taken.has(path)) return path;
    const dot = path.lastIndexOf('.');
    const stem = dot > path.lastIndexOf('/') + 1 ? path.slice(0, dot) : path;
    const ext = path.slice(stem.length);
    let k = 1;
    while (taken.has(`${stem}-${k}${ext}`)) k += 1;
    return `${stem}-${k}${ext}`;
  }

  downloadAllBtn.addEventListener('click', async () => {
    try {
      await loadJsZip();
    } catch (err) {
      return toast('Zip library unavailable.', 'error');
    }
    const zip = new JSZip();
    const taken = new Set();
    receivedFiles.forEach(({ name, blob }) => {
      const path = uniquePath(taken, name);
      taken.add(path);
      zip.file(path, blob);
    });
    downloadBlob(await zip.generateAsync({ type: 'blob' }), `droplink-${session.roomCode}.zip`);
  });

  let jsZipPromise = null;
  function loadJsZip() {
    if (!jsZipPromise) {
      jsZipPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'vendor/jszip.min.js';
        script.onload = resolve;
        script.onerror = () => {
          jsZipPromise = null; // allow a retry
          script.remove();
          reject(new Error('jszip failed to load'));
        };
        document.head.appendChild(script);
      });
    }
    return jsZipPromise;
  }

  function addToFolderBucket({ peerId, folderPath, blob, name }) {
    if (!el.receivedList) return;
    const topFolder = folderPath.split('/')[0];
    const key = `${peerId}::${topFolder}`;
    const innerPath = folderPath.split('/').slice(1).join('/') || name;

    let bucket = folderBuckets.get(key);
    if (!bucket) {
      const item = document.createElement('div');
      item.className = 'received-item received-item--folder';
      item.innerHTML = `
        <span class="received-item__name">📁 ${escapeHtml(topFolder)}</span>
        <span class="received-item__size folder-count">1 file</span>
        <button type="button" class="btn btn--ghost btn--small">Download .zip</button>
      `;
      const files = new Map();
      const countEl = item.querySelector('.folder-count');
      item.querySelector('button').addEventListener('click', async () => {
        try {
          await loadJsZip();
        } catch (err) {
          return toast('Zip library unavailable.', 'error');
        }
        const zip = new JSZip();
        const folder = zip.folder(topFolder);
        files.forEach((fileBlob, relPath) => folder.file(relPath, fileBlob));
        const content = await zip.generateAsync({ type: 'blob' });
        downloadBlob(content, `${topFolder}.zip`);
      });
      el.receivedList.prepend(item);
      bucket = { files, countEl };
      folderBuckets.set(key, bucket);
    }

    // De-duplicate: if two sends produce the same relative path (e.g. the
    // same folder dragged twice), keep both files under a suffixed name so
    // the ZIP contents always match the displayed file count — the previous
    // last-wins behavior showed "2 files" while the ZIP held 4.
    let finalPath = innerPath;
    if (bucket.files.has(finalPath)) {
      const dot = finalPath.lastIndexOf('.');
      const stem = dot > 0 ? finalPath.slice(0, dot) : finalPath;
      const ext = dot > 0 ? finalPath.slice(dot) : '';
      let k = 1;
      while (bucket.files.has(`${stem}-${k}${ext}`)) k += 1;
      finalPath = `${stem}-${k}${ext}`;
    }
    bucket.files.set(finalPath, blob);
    bucket.countEl.textContent = `${bucket.files.size} file${bucket.files.size === 1 ? '' : 's'}`;
  }

  // ---- Chat ---------------------------------------------------------------
  if (el.chatForm) {
    el.chatForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = el.chatInput.value.trim();
      if (!text || !webrtcManager) return;
      if (webrtcManager.getConnectedCount() === 0) {
        toast('No one is connected yet — your message was not sent.', 'error');
        return;
      }
      el.chatInput.value = ''; // clear at once so typing feels instant

      const { timestamp } = await webrtcManager.sendChat(text);
      window.DropLinkChat.renderMessage(el.chatMessages, { username: `${username} (you)`, text, timestamp, isLocal: true });
    });
  }

  const typingEl = document.getElementById('typingIndicator');
  let typingTimer = null;
  let lastTypingSent = 0;

  function showTyping(name) {
    typingEl.textContent = `${name} is typing…`;
    clearTimeout(typingTimer);
    typingTimer = setTimeout(hideTyping, 2500);
  }

  function hideTyping() {
    typingEl.textContent = '';
  }

  el.chatInput.addEventListener('input', () => {
    if (!webrtcManager || !el.chatInput.value || Date.now() - lastTypingSent < 1500) return;
    lastTypingSent = Date.now();
    webrtcManager.sendTyping();
  });

  // Paste a screenshot or copied file anywhere to send it. Text pastes are
  // left alone so the chat box works as usual.
  document.addEventListener('paste', (e) => {
    const files = Array.from((e.clipboardData && e.clipboardData.files) || []);
    if (!files.length) return;
    e.preventDefault();
    sendFiles(
      files.map((file) =>
        file.name === 'image.png'
          ? new File([file], `pasted-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`, { type: file.type })
          : file
      )
    );
  });

  // ---- Leaving --------------------------------------------------------
  if (el.leaveBtn) {
    el.leaveBtn.addEventListener('click', () => {
      leaving = true;
      transmit({ type: 'leave-room' });
      wipeAndExit();
    });
  }

  // A reload keeps the membership (it resumes); closing the tab lets the
  // server's short grace period expire.
  window.addEventListener('beforeunload', () => {
    leaving = true;
    if (webrtcManager) webrtcManager.closeAll();
  });

  start().catch((err) => {
    console.error('DropLink:', err);
    toast('This invitation link is damaged.', 'error');
  });
})();
