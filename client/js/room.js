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
  const params = new URLSearchParams(window.location.search);
  const action = params.get('action'); // 'create' | 'join'
  const requestedCode = (params.get('code') || '').toUpperCase();
  // Client-side sanitization mirrors the server's (signaling.js sanitizeUsername):
  // trimmed, non-empty fallback, capped length. Prevents blank or overlong
  // display names from reaching the server.
  const MAX_USERNAME_LENGTH = 32;
  const rawUsername = params.get('username') || '';
  let username = rawUsername.trim().slice(0, MAX_USERNAME_LENGTH);
  if (!username) {
    username = `Guest-${Math.floor(1000 + Math.random() * 9000)}`;
  }

  // ---- DOM refs ---------------------------------------------------------
  const el = {
    roomCode: document.getElementById('roomCodeValue'),
    copyBtn: document.getElementById('copyCodeBtn'),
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
  let roomCode = null;
  let localUserId = null;
  let webrtcManager = null;
  let cryptoKey = null;
  let sessionToken = null; // lets a dropped signaling socket resume
  let reconnectDelay = 500;
  let leaving = false;
  const roomMembers = new Map(); // userId -> username (everyone the server says is in the room)
  const peerConnState = new Map(); // userId -> 'connecting' | 'connected' | 'disconnected'
  const folderBuckets = new Map(); // `${peerId}::${folderName}` -> { name, files: Map, el, countEl }

  function setConnectionStatus(state, text) {
    if (!el.statusDot) return;
    el.statusDot.className = `status-dot status-dot--${state}`;
    el.statusText.textContent = text;
  }

  // ---- Bootstrap ----------------------------------------------------------
  if (!action || (action === 'join' && !/^DL-[A-Z0-9]{5}$/.test(requestedCode))) {
    window.location.href = 'index.html';
    return;
  }

  connect();

  function connect() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${protocol}//${window.location.host}/ws`);
    setConnectionStatus('connecting', 'Connecting…');

    socket.addEventListener('open', () => {
      reconnectDelay = 500;
      if (sessionToken) {
        socket.send(JSON.stringify({ type: 'resume', roomCode, userId: localUserId, token: sessionToken }));
      } else if (action === 'create') {
        socket.send(JSON.stringify({ type: 'create-room', username }));
      } else {
        socket.send(JSON.stringify({ type: 'join-room', roomCode: requestedCode, username }));
      }
    });

    socket.addEventListener('message', (event) => handleServerMessage(JSON.parse(event.data)));

    socket.addEventListener('close', () => {
      if (leaving) return;
      // Hosts cut long-lived sockets; peer-to-peer links keep working meanwhile.
      setConnectionStatus('connecting', 'Reconnecting…');
      setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 10000);
    });

    socket.addEventListener('error', () => {
      setConnectionStatus('disconnected', 'Connection error');
    });
  }

  async function handleServerMessage(msg) {
    switch (msg.type) {
      case 'room-created':
      case 'room-joined': {
        roomCode = msg.roomCode;
        localUserId = msg.userId;
        sessionToken = msg.token;
        // A refresh should rejoin this room, not create a new one.
        history.replaceState(null, '', `?action=join&code=${roomCode}&username=${encodeURIComponent(msg.username)}`);
        setConnectionStatus('connected', 'Connected');
        renderRoomCode(roomCode);
        renderQrCode(roomCode);

        // Use the server-sanitized username for our own "you" entry so the
        // self label always matches what peers see (the URL param is not
        // trusted — the server is the source of truth for display names).
        const sanitizedSelfName = msg.username;
        roomMembers.set(localUserId, `${sanitizedSelfName} (you)`);
        msg.peers.forEach((p) => roomMembers.set(p.userId, p.username));
        renderUserList();

        cryptoKey = await window.DropLinkCrypto.deriveRoomKey(roomCode);
        webrtcManager = new window.DropLinkWebRTC.WebRTCManager(socket, localUserId, sanitizedSelfName, cryptoKey);
        wireWebrtcEvents();

        // We are the "newcomer" relative to everyone already in the room,
        // so we initiate the connection to each of them.
        msg.peers.forEach((p) => {
          peerConnState.set(p.userId, 'connecting');
          webrtcManager.connectToPeer(p.userId, p.username, true);
        });
        renderUserList();

        if (action === 'create') {
          toast('Room created. Share the code or QR to invite others.', 'success');
        }
        break;
      }

      case 'resumed': {
        setConnectionStatus('connected', 'Connected');
        if (webrtcManager) webrtcManager.socket = socket;
        const present = new Set(msg.peers.map((p) => p.userId));
        roomMembers.forEach((_, userId) => {
          if (userId === localUserId || present.has(userId)) return;
          roomMembers.delete(userId);
          peerConnState.delete(userId);
          webrtcManager.closePeer(userId);
        });
        msg.peers.forEach((p) => {
          roomMembers.set(p.userId, p.username);
          if (!webrtcManager.peers.has(p.userId)) webrtcManager.connectToPeer(p.userId, p.username, true);
        });
        renderUserList();
        break;
      }

      case 'peer-joined': {
        roomMembers.set(msg.userId, msg.username);
        peerConnState.set(msg.userId, 'connecting');
        renderUserList();
        toast(`${msg.username} joined the room`, 'info');
        // They will initiate the WebRTC offer to us; we just wait for it.
        break;
      }

      case 'peer-left': {
        const name = roomMembers.get(msg.userId);
        roomMembers.delete(msg.userId);
        peerConnState.delete(msg.userId);
        if (webrtcManager) webrtcManager.closePeer(msg.userId);
        renderUserList();
        if (name) toast(`${name} left the room`, 'info');
        break;
      }

      case 'signal': {
        if (webrtcManager) await webrtcManager.handleSignal(msg.from, msg.username, msg.data);
        break;
      }

      case 'error': {
        if (msg.code === 'RESUME_FAILED') {
          window.location.reload(); // rejoin from the code in the address bar
          return;
        }
        toast(msg.message || 'Something went wrong.', 'error');
        if (msg.code === 'ROOM_NOT_FOUND' || msg.code === 'INVALID_CODE' || msg.code === 'RATE_LIMITED') {
          setTimeout(() => (window.location.href = 'index.html'), 1800);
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
      peerConnState.set(peerId, state === 'connected' ? 'connected' : state === 'failed' || state === 'closed' ? 'disconnected' : 'connecting');
      renderUserList();
    });

    webrtcManager.addEventListener('peer-connected', (e) => {
      peerConnState.set(e.detail.peerId, 'connected');
      renderUserList();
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

  // ---- Room code / QR -----------------------------------------------------
  function renderRoomCode(code) {
    if (el.roomCode) el.roomCode.textContent = code;
  }

  function inviteUrl(code) {
    return `${window.location.origin}/room.html?action=join&code=${encodeURIComponent(code)}`;
  }

  function renderQrCode(code) {
    if (!el.qr || typeof QRCode === 'undefined') return;
    el.qr.innerHTML = '';
    // eslint-disable-next-line no-new
    new QRCode(el.qr, {
      text: inviteUrl(code),
      width: 176,
      height: 176,
      colorDark: '#0b0e1a',
      colorLight: '#ffffff',
      correctLevel: QRCode.CorrectLevel.M,
    });
  }

  if (el.copyBtn) {
    el.copyBtn.addEventListener('click', async () => {
      if (!roomCode) return;
      try {
        await navigator.clipboard.writeText(roomCode);
        toast('Room code copied', 'success');
      } catch (err) {
        toast('Could not copy — copy it manually.', 'error');
      }
    });
  }

  const copyLinkBtn = document.getElementById('copyLinkBtn');
  if (copyLinkBtn) {
    copyLinkBtn.addEventListener('click', async () => {
      if (!roomCode) return;
      try {
        await navigator.clipboard.writeText(inviteUrl(roomCode));
        toast('Invite link copied', 'success');
      } catch (err) {
        toast('Could not copy — share the room code instead.', 'error');
      }
    });
  }

  if (el.qrDownload) {
    el.qrDownload.addEventListener('click', () => {
      const canvas = el.qr && el.qr.querySelector('canvas');
      if (!canvas) return toast('QR code not ready yet.', 'error');
      const link = document.createElement('a');
      link.download = `droplink-${roomCode}.png`;
      link.href = canvas.toDataURL('image/png');
      link.click();
    });
  }

  // ---- User list ------------------------------------------------------
  function renderUserList() {
    if (!el.userList) return;
    el.userList.innerHTML = '';

    roomMembers.forEach((name, userId) => {
      const isSelf = userId === localUserId;
      const state = isSelf ? 'connected' : peerConnState.get(userId) || 'connecting';

      const li = document.createElement('li');
      li.className = 'user-item';
      li.innerHTML = `
        <span class="user-item__dot user-item__dot--${state}"></span>
        <span class="user-item__name">${escapeHtml(name)}</span>
      `;
      el.userList.appendChild(li);
    });

    if (el.userCount) el.userCount.textContent = String(roomMembers.size);
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  // ---- File sending: drag & drop + pickers -------------------------------
  function sendFiles(fileList) {
    if (!webrtcManager || webrtcManager.getConnectedCount() === 0) {
      toast('No one is connected yet — share the room code first.', 'error');
      return;
    }
    Array.from(fileList).forEach((file) => {
      // Folder drag-and-drop: the browser sets webkitRelativePath on files
      // dropped from a folder (or picked via the folder input), so folder
      // reconstruction works identically for drag-drop and the picker.
      const relPath = file.webkitRelativePath || null;
      const transferId = webrtcManager.sendFileToAll(file, relPath);
      ensureTransferRow(transferId, { name: relPath || file.name, size: file.size, direction: 'send' });
    });
  }

  function sendFolder(fileList) {
    if (!webrtcManager || webrtcManager.getConnectedCount() === 0) {
      toast('No one is connected yet — share the room code first.', 'error');
      return;
    }
    Array.from(fileList).forEach((file) => {
      const relPath = file.webkitRelativePath || file.name;
      const transferId = webrtcManager.sendFileToAll(file, relPath);
      ensureTransferRow(transferId, { name: relPath, size: file.size, direction: 'send' });
    });
  }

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

  function sendPathedFiles(items) {
    if (!webrtcManager || webrtcManager.getConnectedCount() === 0) {
      toast('No one is connected yet — share the room code first.', 'error');
      return;
    }
    items.forEach(({ file, path }) => {
      const transferId = webrtcManager.sendFileToAll(file, path);
      ensureTransferRow(transferId, { name: path || file.name, size: file.size, direction: 'send' });
    });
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
      <div class="transfer-row__bar"><div class="transfer-row__fill" style="width:0%"></div></div>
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
    downloadBlob(await zip.generateAsync({ type: 'blob' }), `droplink-${roomCode}.zip`);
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
      window.location.href = 'index.html';
    });
  }

  window.addEventListener('beforeunload', () => {
    leaving = true;
    try {
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'leave-room' }));
      }
      if (webrtcManager) webrtcManager.closeAll();
    } catch (err) {
      /* best effort */
    }
  });
})();
