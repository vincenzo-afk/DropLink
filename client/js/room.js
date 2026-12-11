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
  const roster = new Map(); // userId -> { perms, guest }
  const routes = new Map(); // userId -> 'local' | 'direct' | 'relay'
  const openMembers = new Set(); // rows with owner controls expanded
  const retries = new Map();
  let files = null;
  let chat = null;
  let media = null;
  let diag = null;
  const relayNext = new Set(); // peers whose next attempt goes through TURN
  const notify = (...args) => window.DropLinkUX?.notify(...args);
  let policy = { chat: true };
  let isGuest = false;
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
  // Guests get no stored credentials at all.
  function saveSession() {
    if (isGuest) return sessionStorage.removeItem(SESSION_KEY);
    const { roomCode, secret, userId, token, protectedRoom } = session;
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ roomCode, secret, userId, token, protectedRoom }));
  }

  /** Random id used only so an owner's "block" can recognise this browser. */
  function deviceId() {
    let id = localStorage.getItem('droplink:device');
    if (!id) {
      id = window.DropLinkSecure.createSecret();
      localStorage.setItem('droplink:device', id);
    }
    return id;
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
    await loadIceConfig();
    credentials = {
      authKey: await window.DropLinkSecure.deriveRoomAuthKey(session.secret, session.password || ''),
      identity: await window.DropLinkSecure.createIdentity(),
    };
    connect();
  }

  /** Public STUN servers from the server; TURN arrives once we are admitted (see applyIce). */
  async function loadIceConfig() {
    let servers = null;
    try {
      const response = await fetch('config', { cache: 'no-store' });
      if (response.ok) servers = (await response.json()).iceServers;
    } catch {
      /* keep the built-in list */
    }
    applyIce(servers || window.DropLinkWebRTC.WebRTCManager.iceServers);
  }

  let iceRefresh = null;
  /**
   * Use a server list; strict mode keeps only this site's own servers. Short-lived
   * TURN credentials ("expiry:droplink") are renewed over the socket before they lapse.
   */
  function applyIce(servers) {
    if (!Array.isArray(servers)) return;
    const ownHost = (url) => String(url).replace(/^(stun|turns?):/, '').split(/[:?]/)[0] === window.location.hostname;
    const usable = servers.filter((server) => server && (typeof server.urls === 'string' || Array.isArray(server.urls)));
    const list = window.DropLinkSettings.get('strict') ? usable.filter((server) => [].concat(server.urls).every(ownHost)) : usable;
    window.DropLinkWebRTC.WebRTCManager.setIceServers(list);
    clearTimeout(iceRefresh);
    const expiry = Math.min(...list.map((s) => Number(String(s.username || '').split(':')[0]) || Infinity));
    if (Number.isFinite(expiry)) {
      const wait = Math.max(60000, (expiry * 1000 - Date.now()) * 0.75);
      iceRefresh = setTimeout(() => transmit({ type: 'ice-refresh' }), Math.min(wait, 2 ** 31 - 1));
    }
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
        transmit({ type: 'join-room', roomCode: session.roomCode, ticket: session.ticket, intro, device: deviceId() });
      } else {
        transmit({ type: 'create-room', device: deviceId() });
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
      setupFiles();
    }
    webrtcManager.socket = socket;
    roomMembers.set(session.userId, `${username} (you)`);
    if (msg.roster) {
      roster.clear();
      Object.entries(msg.roster).forEach(([id, member]) => roster.set(id, member));
    }
    ownerId = msg.owner;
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
      webrtcManager.connectToPeer(peerId, 'Connecting…', true, { relay: relayNext.has(peerId) });
    });
    renderUserList();
  }

  function forgetPeer(peerId) {
    if (files) {
      files.holdForLater(peerId); // offline queue, if enabled
      files.manager.peerGone(peerId);
    }
    chat?.peerLeft(peerId);
    media?.peerLeft(peerId);
    relayNext.delete(peerId);
    roster.delete(peerId);
    routes.delete(peerId);
    if (webrtcManager) webrtcManager.closePeer(peerId);
    roomMembers.delete(peerId);
    peerConnState.delete(peerId);
    safetyNumbers.delete(peerId);
    verified.delete(peerId);
    renderUserList();
    if (files) files.renderRecipients();
  }

  /** Drop every secret and file held by this tab, then go home. */
  async function wipeAndExit() {
    leaving = true;
    sessionStorage.removeItem(SESSION_KEY);
    if (webrtcManager) webrtcManager.closeAll();
    if (files) await files.wipe().catch(() => {});
    chat?.wipe();
    media?.wipe();
    await window.DropLinkPrivacyCenter.cleanup({ everything: window.DropLinkSettings.get('cleanupOnLeave') }).catch(() => {});
    credentials = null;
    session = {}; // late events during navigation must not throw
    window.location.href = 'index.html';
  }

  async function handleServerMessage(msg) {
    if (msg.ice) applyIce(msg.ice);
    switch (msg.type) {
      case 'ice':
        break;
      case 'room-created':
      case 'room-joined': {
        Object.assign(session, { roomCode: msg.roomCode, userId: msg.userId, token: msg.token, ticket: undefined });
        isGuest = Boolean(msg.guest);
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
        isGuest = Boolean(msg.guest);
        saveSession();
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
        if (resumingPage && mayInvite()) requestInvite();
        resumingPage = false;
        break;
      }

      case 'peer-joined':
        if (msg.member) roster.set(msg.userId, msg.member);
        roomMembers.set(msg.userId, 'Connecting…');
        peerConnState.set(msg.userId, 'connecting');
        removeJoinRequest(msg.userId);
        renderUserList();
        break;

      case 'peer-reset':
        if (files) files.manager.peerGone(msg.userId, 'in');
        if (webrtcManager) webrtcManager.closePeer(msg.userId);
        peerConnState.set(msg.userId, 'connecting');
        renderUserList();
        break;

      case 'peer-left': {
        const name = roomMembers.get(msg.userId);
        forgetPeer(msg.userId);
        if (name) toast(`${name} ${msg.kicked ? 'was removed' : 'left the room'}`, 'info');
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

      case 'permissions': {
        const member = roster.get(msg.userId);
        if (member) member.perms = msg.perms;
        if (msg.userId === session.userId) {
          applyPermissions();
          if (mayInvite()) requestInvite();
          toast('The owner changed your permissions', 'info');
        }
        renderUserList();
        break;
      }

      case 'kicked':
        toast(msg.blocked ? 'You were blocked from this room.' : 'You were removed from this room.', 'error');
        leaving = true;
        setTimeout(wipeAndExit, 1500);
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
        toast(msg.reason === 'expired' ? 'The room has expired' : 'The room was destroyed', 'error');
        leaving = true;
        setTimeout(wipeAndExit, 1200);
        break;

      case 'error': {
        if (msg.code === 'RESUME_FAILED') return wipeAndExit();
        toast(msg.message || 'Something went wrong.', 'error');
        if (!joined && ['ROOM_NOT_FOUND', 'INVITE_INVALID', 'ROOM_LOCKED', 'RATE_LIMITED', 'BLOCKED', 'ROOM_FULL'].includes(msg.code)) {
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
      // A link that stays 'disconnected' (network change, sleep) is rebuilt
      // instead of waiting ~30s for ICE to give up; transfers then resume.
      if (state === 'disconnected') {
        setTimeout(() => {
          if (webrtcManager.peers.get(peerId)?.pc.connectionState === 'disconnected') webrtcManager.closePeer(peerId);
        }, 5000);
      }
      renderUserList();
    });

    webrtcManager.addEventListener('peer-failed', (e) => {
      const { peerId, reason, relayTried } = e.detail;
      diag?.recordFailure(peerId, reason);
      if (!relayTried && window.DropLinkWebRTC.WebRTCManager.relayAvailable) {
        relayNext.add(peerId); // automatic fallback: the next attempt is relayed
        toast(`Direct connection to ${roomMembers.get(peerId) || 'someone'} failed; retrying through the relay.`, 'info');
      } else {
        toast(`Could not connect to ${roomMembers.get(peerId) || 'someone'}: ${reason}`, 'error');
      }
    });

    webrtcManager.addEventListener('peer-connected', (e) => {
      const { peerId, username: name, safety } = e.detail;
      roomMembers.set(peerId, name);
      safetyNumbers.set(peerId, safety);
      verified.delete(peerId);
      peerConnState.set(peerId, 'connected');
      retries.delete(peerId);
      renderUserList();
      files.renderRecipients();
      files.manager.peerReady(peerId);
      files.resumeFor(peerId);
      media.peerConnected(peerId);
      refreshRoutes();
      toast(`${name} connected securely`, 'success');
      notify('join', `${name} joined the room`);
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
      const { peerId } = e.detail;
      peerConnState.set(peerId, 'disconnected');
      files.manager.peerLost(peerId);
      files.renderRecipients();
      renderUserList();
      scheduleReconnect(peerId);
    });
    webrtcManager.addEventListener('file-message', (e) => files.manager.handle(e.detail.peerId, e.detail.msg));
    webrtcManager.addEventListener('bytes', (e) => files.manager.handleBytes(e.detail.peerId, e.detail.bytes));

    webrtcManager.addEventListener('typing', (e) => mayHear(e.detail.peerId) && showTyping(e.detail.username));

    webrtcManager.addEventListener('chat-event', (e) => chat.handle(e.detail.peerId, e.detail.username, e.detail.msg));
    webrtcManager.addEventListener('call-event', (e) => {
      const { peerId, msg } = e.detail;
      // Someone whose chat is switched off cannot start calls or show a screen either; leaving is always allowed.
      const stopping = msg.type === 'call-leave' || (msg.type === 'call-screen' && !msg.on);
      if (!mayHear(peerId) && !stopping) return;
      media.handle(peerId, msg).catch((err) => console.warn('DropLink:', err));
    });

  }

  // ---- Files, reconnection and routes ---------------------------------------
  const connectedPeers = () =>
    Array.from(webrtcManager.peers.entries())
      .filter(([, peer]) => peer.connected)
      .map(([id, peer]) => ({ id, name: peer.username }));

  const mayHear = (peerId) => policy.chat !== false && roster.get(peerId)?.perms.chat !== false;
  const may = (name) => session.userId === ownerId || roster.get(session.userId)?.perms[name] !== false;
  const mayInvite = () => session.userId === ownerId || roster.get(session.userId)?.perms.invite === true;

  function setupFiles() {
    files = window.DropLinkFiles.create({
      link: webrtcManager,
      toast,
      getPeers: connectedPeers,
      nameOf: (peerId) => roomMembers.get(peerId) || 'someone',
      maySend: (peerId) => roster.get(peerId)?.perms.send !== false,
      canSend: () => may('send'),
      roomCode: () => session.roomCode,
    });
    setInterval(refreshRoutes, 3000);

    const nameOf = (peerId) => roomMembers.get(peerId) || 'someone';
    chat = window.DropLinkChat.create({
      link: () => webrtcManager,
      selfName: username,
      nameOf,
      mayHear,
      canChat: () => !el.chatInput.disabled,
      toast,
      notify,
      onRemote: hideTyping,
    });
    media = window.DropLinkMedia.create({
      link: () => webrtcManager,
      selfId: () => session.userId,
      nameOf,
      toast,
      notify,
      onChange: renderUserList,
    });
    diag = window.DropLinkNetDiag.create({ link: () => webrtcManager, media: () => media, nameOf, onQuality: renderUserList });
    $('diagModal').addEventListener('modal-open', () => diag.poll().then(diag.render));
    $('privacyModal').addEventListener('modal-open', () => window.DropLinkPrivacyCenter.render());
  }

  // Back online after a network change: rebuild broken links straight away.
  window.addEventListener('online', () => {
    if (!webrtcManager) return;
    roomMembers.forEach((name, peerId) => {
      if (peerId === session.userId || webrtcManager.peers.get(peerId)?.connected) return;
      retries.delete(peerId);
      scheduleReconnect(peerId);
    });
  });

  /** A failed link to someone still in the room is rebuilt, with backoff. */
  function scheduleReconnect(peerId) {
    const attempt = retries.get(peerId) || 0;
    if (leaving || attempt >= 5 || session.userId > peerId) return;
    retries.set(peerId, attempt + 1);
    setTimeout(() => {
      if (leaving || !roomMembers.has(peerId) || webrtcManager.peers.get(peerId)?.connected) return;
      webrtcManager.closePeer(peerId);
      connectTo([peerId]);
    }, 1500 * 2 ** attempt);
  }

  async function refreshRoutes() {
    let changed = false;
    for (const peerId of webrtcManager.peers.keys()) {
      const route = await webrtcManager.route(peerId).catch(() => null);
      if (route && routes.get(peerId) !== route) {
        routes.set(peerId, route);
        changed = true;
      }
    }
    if (changed) renderUserList();
  }

  // ---- Invitations ----------------------------------------------------------
  function inviteUrl() {
    const parts = new URLSearchParams({ r: session.roomCode, k: session.secret, t: invite.ticket });
    if (session.protectedRoom) parts.set('p', '1');
    return `${window.location.origin}/room.html#${parts}`;
  }

  function requestInvite() {
    transmit({
      type: 'create-invite',
      ttlSeconds: Number($('inviteTtl').value),
      once: $('inviteOnce').checked,
      guest: $('inviteGuest').checked,
    });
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
  $('inviteGuest').addEventListener('change', requestInvite);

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
    applyPermissions();
    renderUserList();
  }

  function applyPermissions() {
    $('invitePanel').hidden = !mayInvite();
    const allowed = policy.chat !== false && may('chat');
    el.chatInput.disabled = !allowed;
    el.chatInput.placeholder = allowed ? 'Message this room…' : 'Chat is turned off';
    el.chatForm.querySelectorAll('button').forEach((button) => (button.disabled = !allowed));
    $('pickFilesBtn').disabled = $('pickFolderBtn').disabled = !may('send');
  }

  function applyPolicy(next) {
    policy = next;
    $('lockToggle').checked = policy.locked;
    $('approvalToggle').checked = policy.approval;
    $('chatToggle').checked = policy.chat;
    $('maxSelect').value = String(policy.maxParticipants);
    if (!policy.expiresAt) $('lifetimeSelect').value = '0';
    $('roomExpiry').hidden = !policy.expiresAt;
    if (policy.expiresAt) {
      const time = new Date(policy.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      $('roomExpiry').textContent = `Room closes at ${time}`;
    }
    applyPermissions();
  }

  $('chatToggle').addEventListener('change', (e) => transmit({ type: 'set-policy', chat: e.target.checked }));
  $('maxSelect').addEventListener('change', (e) => transmit({ type: 'set-policy', maxParticipants: Number(e.target.value) }));
  $('lifetimeSelect').addEventListener('change', (e) => transmit({ type: 'set-policy', lifetimeSeconds: Number(e.target.value) }));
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
      const route = { local: 'direct (local network)', direct: 'direct P2P', relay: 'relayed' }[routes.get(userId)];
      const quality = !isSelf && diag?.quality(userId);
      const tags = [
        userId === ownerId && 'owner',
        roster.get(userId)?.guest && 'guest',
        !isSelf && route,
        quality && `${quality} connection`,
        !isSelf && media?.inCall(userId) && 'in call',
        isSelf && media?.active() && 'in call',
        !isSelf && media?.isSharing(userId) && 'sharing screen',
      ].filter(Boolean);
      li.innerHTML = `
        <span class="user-item__dot user-item__dot--${state}"></span>
        <span class="user-item__name">${escapeHtml(name)} <span class="badge">${tags.join(' · ')}</span></span>
      `;
      const safety = safetyNumbers.get(userId);
      if (safety && !isSelf) li.append(...verificationControls(userId, safety));
      if (!isSelf && ownerId === session.userId && roster.has(userId)) li.append(...memberControls(userId));
      el.userList.appendChild(li);
    });

    if (el.userCount) el.userCount.textContent = String(roomMembers.size);
  }

  function memberControls(userId) {
    const action = (text, onClick, className = 'link-btn') => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = className;
      button.textContent = text;
      button.addEventListener('click', onClick);
      return button;
    };
    const toggle = action('Manage', () => {
      if (!openMembers.delete(userId)) openMembers.add(userId);
      renderUserList();
    }, 'link-btn manage-btn');
    if (!openMembers.has(userId)) return [toggle];

    const panel = document.createElement('div');
    panel.className = 'member-controls';
    const { perms, guest } = roster.get(userId);
    [['send', 'Send files'], ['chat', 'Chat'], ['invite', 'Invite']].forEach(([key, text]) => {
      const label = document.createElement('label');
      label.className = 'check';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.dataset.perm = key;
      box.checked = perms[key];
      box.disabled = guest && key === 'invite';
      box.addEventListener('change', () => transmit({ type: 'set-permissions', userId, perms: { [key]: box.checked } }));
      label.append(box, document.createTextNode(text));
      panel.append(label);
    });
    panel.append(
      action('Kick', () => transmit({ type: 'kick', userId, block: false }), 'link-btn kick-btn'),
      action('Block', () => transmit({ type: 'kick', userId, block: true }), 'link-btn block-btn')
    );
    return [toggle, panel];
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

  // ---- Typing indicator (messages themselves live in chat.js) -----------------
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
