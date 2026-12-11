/**
 * webrtc.js
 * ---------
 * Manages a mesh of RTCPeerConnections (one per peer in the room) and
 * the chunked, encrypted file transfer protocol that runs over each
 * peer's DataChannel.
 *
 * The server (see server/signaling.js) is only ever used to relay the
 * SDP offer/answer and ICE candidates needed to open a DataChannel.
 * Once `dc.onopen` fires, every byte — chat text and file chunks —
 * flows directly between the two browsers.
 *
 * Events dispatched (via EventTarget) for room.js / chat.js to consume:
 *   'peer-connected'    { peerId, username }
 *   'peer-disconnected' { peerId }
 *   'peer-status'       { peerId, state }
 *   'chat-message'      { peerId, username, text, timestamp }
 *   'file-incoming'     { transferId, peerId, name, size, fileType, folderPath }
 *   'file-progress'     { transferId, peerId, direction, bytesTransferred, totalBytes, speedBps }
 *   'file-complete'     { transferId, peerId, name, blob, folderPath, size }
 */

// Wire message = chunk + 28 bytes (IV + GCM tag), kept within the 64KB
// message size every current browser accepts.
const CHUNK_SIZE = 64 * 1024 - 28;
const READ_BATCH = 16; // chunks read from disk and encrypted together (~1MB)
const MAX_BUFFERED_AMOUNT = 4 * 1024 * 1024; // pause sending above 4MB queued
const PROGRESS_THROTTLE_MS = 150;

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

/** Strip directory parts and control chars from a peer-supplied file name. */
function sanitizeFileName(name) {
  const base = String(name || '').split(/[\\/]/).pop().replace(/[\x00-\x1f]/g, '').trim();
  return base && base !== '.' && base !== '..' ? base.slice(0, 255) : 'file';
}

/** Normalize a peer-supplied relative path: no '..', no absolute paths. */
function sanitizeRelativePath(path) {
  if (typeof path !== 'string' || !path) return null;
  const parts = path
    .split(/[\\/]+/)
    .map((p) => p.replace(/[\x00-\x1f]/g, '').trim())
    .filter((p) => p && p !== '.' && p !== '..' && !/^[a-zA-Z]:$/.test(p));
  return parts.length ? parts.join('/') : null;
}

class WebRTCManager extends EventTarget {
  constructor(socket, localUserId, localUsername, cryptoKey) {
    super();
    this.socket = socket;
    this.localUserId = localUserId;
    this.localUsername = localUsername;
    this.cryptoKey = cryptoKey;

    /** @type {Map<string, PeerRecord>} */
    this.peers = new Map();
    this._transferCounter = 0;
  }

  // ---------------------------------------------------------------------
  // Connection lifecycle
  // ---------------------------------------------------------------------

  connectToPeer(peerId, username, isInitiator) {
    if (this.peers.has(peerId)) return this.peers.get(peerId);

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    const peer = {
      pc,
      dc: null,
      username,
      connected: false,
      pendingCandidates: [],
      sendQueue: [],
      sending: false,
      activeIncomingTransfer: null,
      incomingTransfers: new Map(),
    };
    this.peers.set(peerId, peer);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this._sendSignal(peerId, { type: 'ice-candidate', candidate: event.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      this._emit('peer-status', { peerId, state: pc.connectionState });
      if (['failed', 'closed'].includes(pc.connectionState)) {
        this._teardownPeer(peerId);
      }
    };

    if (isInitiator) {
      const dc = pc.createDataChannel('droplink', { ordered: true });
      this._setupDataChannel(peerId, dc);

      pc.onnegotiationneeded = async () => {
        try {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          this._sendSignal(peerId, { type: 'offer', sdp: pc.localDescription });
        } catch (err) {
          console.error('DropLink: negotiation failed', err);
        }
      };
    } else {
      pc.ondatachannel = (event) => this._setupDataChannel(peerId, event.channel);
    }

    return peer;
  }

  async handleSignal(fromUserId, fromUsername, data) {
    let peer = this.peers.get(fromUserId);

    if (data.type === 'offer') {
      // Both sides offered (possible after a signaling reconnect): start over
      // as the answering side.
      if (peer && !peer.connected && peer.pc.signalingState !== 'stable') {
        peer.pc.onconnectionstatechange = null;
        peer.pc.close();
        this.peers.delete(fromUserId);
        peer = null;
      }
      if (!peer) peer = this.connectToPeer(fromUserId, fromUsername, false);
      await peer.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      await this._flushPendingCandidates(peer);

      const answer = await peer.pc.createAnswer();
      await peer.pc.setLocalDescription(answer);
      this._sendSignal(fromUserId, { type: 'answer', sdp: peer.pc.localDescription });
      return;
    }

    if (!peer) return; // answer/candidate with no known peer — ignore

    if (data.type === 'answer') {
      await peer.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      await this._flushPendingCandidates(peer);
    } else if (data.type === 'ice-candidate' && data.candidate) {
      if (peer.pc.remoteDescription) {
        try {
          await peer.pc.addIceCandidate(new RTCIceCandidate(data.candidate));
        } catch (err) {
          console.warn('DropLink: failed to add ICE candidate', err);
        }
      } else {
        peer.pendingCandidates.push(data.candidate);
      }
    }
  }

  closePeer(peerId) {
    this._teardownPeer(peerId);
  }

  closeAll() {
    for (const peerId of Array.from(this.peers.keys())) {
      this._teardownPeer(peerId);
    }
  }

  getConnectedCount() {
    let n = 0;
    for (const peer of this.peers.values()) if (peer.connected) n++;
    return n;
  }

  // ---------------------------------------------------------------------
  // Chat
  // ---------------------------------------------------------------------

  async sendChat(text) {
    const timestamp = Date.now();
    const cipher = await window.DropLinkCrypto.encryptText(this.cryptoKey, text);
    const envelope = JSON.stringify({
      type: 'chat',
      from: this.localUserId,
      username: this.localUsername,
      timestamp,
      cipher,
    });

    for (const peer of this.peers.values()) {
      if (peer.dc && peer.dc.readyState === 'open') peer.dc.send(envelope);
    }

    return { timestamp };
  }

  sendTyping() {
    const envelope = JSON.stringify({ type: 'typing' });
    for (const peer of this.peers.values()) {
      if (peer.dc && peer.dc.readyState === 'open') peer.dc.send(envelope);
    }
  }

  // ---------------------------------------------------------------------
  // File transfer
  // ---------------------------------------------------------------------

  /** Send a File (or a File carrying a folderPath) to every connected peer. */
  sendFileToAll(file, folderPath = null) {
    const transferId = `t${Date.now()}-${this._transferCounter++}`;
    for (const [peerId, peer] of this.peers.entries()) {
      if (!peer.dc || peer.dc.readyState !== 'open') continue;
      peer.sendQueue.push({ transferId, file, folderPath });
      this._pumpSendQueue(peerId);
    }
    return transferId;
  }

  async _pumpSendQueue(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer || peer.sending) return;
    const job = peer.sendQueue.shift();
    if (!job) return;

    peer.sending = true;
    try {
      await this._sendFile(peerId, job.transferId, job.file, job.folderPath);
    } catch (err) {
      console.error('DropLink: file send failed', err);
    } finally {
      peer.sending = false;
      if (peer.sendQueue.length) this._pumpSendQueue(peerId);
    }
  }

  async _sendFile(peerId, transferId, file, folderPath) {
    const peer = this.peers.get(peerId);
    if (!peer || !peer.dc || peer.dc.readyState !== 'open') return;
    const dc = peer.dc;

    dc.send(JSON.stringify({
      type: 'file-meta',
      transferId,
      name: file.name,
      size: file.size,
      fileType: file.type || 'application/octet-stream',
      folderPath,
    }));

    let offset = 0;
    let lastEmit = 0;
    const startTime = performance.now();

    while (offset < file.size) {
      // One disk read per batch, then encrypt the batch in parallel.
      const block = await file.slice(offset, offset + CHUNK_SIZE * READ_BATCH).arrayBuffer();
      const pending = [];
      for (let i = 0; i < block.byteLength; i += CHUNK_SIZE) {
        const view = new Uint8Array(block, i, Math.min(CHUNK_SIZE, block.byteLength - i));
        pending.push(window.DropLinkCrypto.encryptBuffer(this.cryptoKey, view));
      }

      for (const encrypted of await Promise.all(pending)) {
        if (dc.bufferedAmount > MAX_BUFFERED_AMOUNT) {
          await this._waitForBufferedAmountLow(dc);
        }
        if (dc.readyState !== 'open') return; // peer vanished mid-transfer
        dc.send(encrypted);
      }

      offset += block.byteLength;

      const now = performance.now();
      if (now - lastEmit > PROGRESS_THROTTLE_MS || offset === file.size) {
        lastEmit = now;
        const elapsedSec = (now - startTime) / 1000;
        this._emit('file-progress', {
          transferId,
          peerId,
          direction: 'send',
          bytesTransferred: offset,
          totalBytes: file.size,
          speedBps: elapsedSec > 0 ? offset / elapsedSec : 0,
        });
      }
    }

    if (dc.readyState === 'open') {
      dc.send(JSON.stringify({ type: 'file-complete', transferId }));
    }
  }

  _waitForBufferedAmountLow(dc) {
    return new Promise((resolve) => {
      dc.bufferedAmountLowThreshold = 1 * 1024 * 1024;
      // Also resolve on close, or a vanished peer would stall the send queue.
      const done = () => {
        dc.removeEventListener('bufferedamountlow', done);
        dc.removeEventListener('close', done);
        resolve();
      };
      dc.addEventListener('bufferedamountlow', done);
      dc.addEventListener('close', done);
    });
  }

  // ---------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------

  _setupDataChannel(peerId, dc) {
    dc.binaryType = 'arraybuffer';
    const peer = this.peers.get(peerId);
    peer.dc = dc;

    dc.onopen = () => {
      peer.connected = true;
      this._emit('peer-connected', { peerId, username: peer.username });
    };

    dc.onclose = () => {
      peer.connected = false;
      this._emit('peer-disconnected', { peerId });
    };

    // Process messages strictly in arrival order. Decryption is async, so
    // without this chain a 'file-complete' could be handled while the last
    // chunks are still decrypting, producing a truncated/reordered file.
    let inbox = Promise.resolve();
    dc.onmessage = (event) => {
      // Start decrypting as soon as a chunk arrives (many run in parallel);
      // only the bookkeeping below is serialized.
      let plain = null;
      if (typeof event.data !== 'string') {
        plain = window.DropLinkCrypto.decryptBuffer(this.cryptoKey, event.data);
        plain.catch(() => {}); // reported by the chain below
      }
      inbox = inbox
        .then(() => this._handleChannelMessage(peerId, event, plain))
        .catch((err) => console.warn('DropLink: dropped a malformed message', err));
    };
  }

  async _handleChannelMessage(peerId, event, plain) {
    const peer = this.peers.get(peerId);
    if (!peer) return;

    if (typeof event.data === 'string') {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (err) {
        return;
      }
      return this._handleControlMessage(peerId, peer, msg);
    }

    // Binary payload = an encrypted chunk belonging to the active incoming transfer.
    const transferId = peer.activeIncomingTransfer;
    if (!transferId) return;
    const transfer = peer.incomingTransfers.get(transferId);
    if (!transfer) return;

    const decrypted = await plain;

    transfer.chunks.push(decrypted);
    transfer.bytesReceived += decrypted.byteLength;

    const now = performance.now();
    if (now - transfer.lastEmit > PROGRESS_THROTTLE_MS || transfer.bytesReceived >= transfer.size) {
      transfer.lastEmit = now;
      const elapsedSec = (now - transfer.startTime) / 1000;
      this._emit('file-progress', {
        transferId,
        peerId,
        direction: 'receive',
        bytesTransferred: transfer.bytesReceived,
        totalBytes: transfer.size,
        speedBps: elapsedSec > 0 ? transfer.bytesReceived / elapsedSec : 0,
      });
    }
  }

  async _handleControlMessage(peerId, peer, msg) {
    switch (msg.type) {
      case 'file-meta': {
        msg.name = sanitizeFileName(msg.name);
        msg.folderPath = sanitizeRelativePath(msg.folderPath);
        msg.size = Number.isFinite(msg.size) && msg.size >= 0 ? msg.size : 0;
        peer.activeIncomingTransfer = msg.transferId;
        peer.incomingTransfers.set(msg.transferId, {
          name: msg.name,
          size: msg.size,
          fileType: msg.fileType,
          folderPath: msg.folderPath || null,
          chunks: [],
          bytesReceived: 0,
          startTime: performance.now(),
          lastEmit: 0,
        });
        this._emit('file-incoming', {
          transferId: msg.transferId,
          peerId,
          name: msg.name,
          size: msg.size,
          fileType: msg.fileType,
          folderPath: msg.folderPath || null,
        });
        break;
      }
      case 'file-complete': {
        const transfer = peer.incomingTransfers.get(msg.transferId);
        if (!transfer) break;
        const blob = new Blob(transfer.chunks, { type: transfer.fileType });
        this._emit('file-complete', {
          transferId: msg.transferId,
          peerId,
          name: transfer.name,
          blob,
          folderPath: transfer.folderPath,
          size: transfer.size,
        });
        peer.incomingTransfers.delete(msg.transferId);
        if (peer.activeIncomingTransfer === msg.transferId) peer.activeIncomingTransfer = null;
        break;
      }
      case 'typing':
        this._emit('typing', { peerId, username: peer.username });
        break;
      case 'chat': {
        const text = await window.DropLinkCrypto.decryptText(this.cryptoKey, msg.cipher);
        this._emit('chat-message', {
          peerId,
          // Use the name the signaling server announced for this peer, not
          // one the peer self-declares per message (prevents impersonation).
          username: peer.username,
          text,
          timestamp: msg.timestamp,
        });
        break;
      }
      default:
        break;
    }
  }

  async _flushPendingCandidates(peer) {
    while (peer.pendingCandidates.length) {
      const candidate = peer.pendingCandidates.shift();
      try {
        await peer.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.warn('DropLink: failed to add queued ICE candidate', err);
      }
    }
  }

  _teardownPeer(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    try {
      if (peer.dc) peer.dc.close();
      peer.pc.close();
    } catch (err) {
      /* already closed */
    }
    this.peers.delete(peerId);
    this._emit('peer-disconnected', { peerId });
  }

  _sendSignal(target, data) {
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: 'signal', target, data }));
    }
  }

  _emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }
}

window.DropLinkWebRTC = { WebRTCManager };
