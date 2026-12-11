/**
 * webrtc.js
 * ---------
 * A mesh of RTCPeerConnections, one per peer. Each data channel starts with
 * an authenticated ephemeral key exchange (see secure.js); after that every
 * frame, including names and file metadata, is encrypted with a key only
 * those two browsers hold. The signaling server never has any of these keys.
 *
 * Events: 'peer-connected' {peerId, username, safety}, 'peer-disconnected',
 * 'peer-rejected', 'peer-rekeyed', 'peer-status', 'typing', 'chat-message',
 * 'file-incoming', 'file-progress', 'file-complete'.
 */

// Wire message = chunk + 30 bytes (epoch, IV, kind, GCM tag), kept within the
// 64KB message size every current browser accepts.
const CHUNK_SIZE = 64 * 1024 - 30;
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
  /** `credentials` = { authKey, identity } and never leaves the browser. */
  constructor(socket, localUserId, localUsername, credentials) {
    super();
    this.socket = socket;
    this.localUserId = localUserId;
    this.localUsername = localUsername;
    this.credentials = credentials;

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
      keys: new Map(), // epoch -> AES key
      sendEpoch: 0,
      ephemeral: null,
      peerEphemeral: null,
      rekey: null,
      outbox: Promise.resolve(),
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

  async handleSignal(fromUserId, data) {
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
      if (!peer) peer = this.connectToPeer(fromUserId, 'Connecting…', false);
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
    await this._broadcast({ type: 'chat', timestamp, text });
    return { timestamp };
  }

  sendTyping() {
    this._broadcast({ type: 'typing' });
  }

  _broadcast(message) {
    return Promise.all(
      Array.from(this.peers.values()).filter((peer) => peer.connected).map((peer) => this._send(peer, message))
    );
  }

  /** Encrypt and send, preserving the order of calls. */
  _send(peer, message) {
    peer.outbox = peer.outbox
      .then(async () => {
        const frame = await window.DropLinkSecure.seal(peer.keys.get(peer.sendEpoch), peer.sendEpoch, message);
        if (peer.dc && peer.dc.readyState === 'open') peer.dc.send(frame);
      })
      .catch((err) => console.warn('DropLink: could not send', err));
    return peer.outbox;
  }

  // ---------------------------------------------------------------------
  // Key rotation
  // ---------------------------------------------------------------------

  /** Replace every session key with one from fresh ephemeral key pairs. */
  rotateKeys() {
    for (const [peerId, peer] of this.peers.entries()) {
      if (!peer.connected) continue;
      // One side drives each pair, so two rotations can never collide.
      if (this.localUserId < peerId) this._startRekey(peer);
      else this._send(peer, { type: 'rekey-please' });
    }
  }

  async _startRekey(peer) {
    if (peer.rekey) return;
    peer.rekey = { epoch: (peer.sendEpoch + 1) % 256 };
    peer.rekey.ephemeral = await window.DropLinkSecure.createEphemeral();
    await this._send(peer, {
      type: 'rekey',
      epoch: peer.rekey.epoch,
      ephemeral: window.DropLinkSecure.toBase64Url(peer.rekey.ephemeral.publicRaw),
    });
  }

  async _handleRekey(peerId, peer, msg) {
    const Secure = window.DropLinkSecure;
    const theirs = Secure.fromBase64Url(msg.ephemeral);
    if (msg.type === 'rekey') {
      const ephemeral = await Secure.createEphemeral();
      peer.keys.set(msg.epoch, await this._deriveKey(peerId, ephemeral, theirs, msg.epoch));
      // The reply goes out under the old key, then we switch.
      await this._send(peer, { type: 'rekey-ack', epoch: msg.epoch, ephemeral: Secure.toBase64Url(ephemeral.publicRaw) });
    } else {
      if (!peer.rekey || peer.rekey.epoch !== msg.epoch) return;
      peer.keys.set(msg.epoch, await this._deriveKey(peerId, peer.rekey.ephemeral, theirs, msg.epoch));
      peer.rekey = null;
    }
    const previous = peer.sendEpoch;
    peer.sendEpoch = msg.epoch;
    // Old key stays briefly for frames already in flight, then is discarded.
    setTimeout(() => peer.keys.delete(previous), 10000);
    this._emit('peer-rekeyed', { peerId, epoch: msg.epoch });
  }

  // ---------------------------------------------------------------------
  // File transfer
  // ---------------------------------------------------------------------

  /** Send a File (or a File carrying a folderPath) to every connected peer. */
  sendFileToAll(file, folderPath = null) {
    const transferId = `t${Date.now()}-${this._transferCounter++}`;
    for (const [peerId, peer] of this.peers.entries()) {
      if (!peer.connected) continue;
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

    await this._send(peer, {
      type: 'file-meta',
      transferId,
      name: file.name,
      size: file.size,
      fileType: file.type || 'application/octet-stream',
      folderPath,
    });

    let offset = 0;
    let lastEmit = 0;
    const startTime = performance.now();

    while (offset < file.size) {
      // One disk read per batch, then encrypt the batch in parallel.
      const block = await file.slice(offset, offset + CHUNK_SIZE * READ_BATCH).arrayBuffer();
      const pending = [];
      for (let i = 0; i < block.byteLength; i += CHUNK_SIZE) {
        const view = new Uint8Array(block, i, Math.min(CHUNK_SIZE, block.byteLength - i));
        pending.push(window.DropLinkSecure.seal(peer.keys.get(peer.sendEpoch), peer.sendEpoch, view));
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

    await this._send(peer, { type: 'file-complete', transferId });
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
    const Secure = window.DropLinkSecure;

    dc.onopen = async () => {
      peer.ephemeral = await Secure.createEphemeral();
      const hello = await Secure.createHello({
        ...this.credentials, ephemeral: peer.ephemeral, from: this.localUserId, to: peerId,
      });
      dc.send(JSON.stringify(hello));
    };

    dc.onclose = () => {
      peer.connected = false;
      this._emit('peer-disconnected', { peerId });
    };

    // Frames are processed strictly in arrival order, but decryption starts
    // immediately whenever the key is already known.
    let inbox = Promise.resolve();
    dc.onmessage = ({ data }) => {
      let early = null;
      if (typeof data !== 'string' && peer.keys.has(new Uint8Array(data, 0, 1)[0])) {
        early = Secure.open(peer.keys, data);
        early.catch(() => {}); // reported by the chain below
      }
      inbox = inbox
        .then(async () => {
          if (typeof data === 'string') return this._handleHello(peerId, peer, JSON.parse(data));
          const frame = await (early || Secure.open(peer.keys, data));
          if (frame.bytes) return this._handleChunk(peerId, peer, frame.bytes);
          return this._handleControlMessage(peerId, peer, frame.json);
        })
        .catch((err) => console.warn('DropLink: dropped a bad frame', err));
    };
  }

  /** The only cleartext message: it proves the peer holds the invite secret. */
  async _handleHello(peerId, peer, hello) {
    if (hello.type !== 'hello' || peer.keys.size) return;
    const Secure = window.DropLinkSecure;
    while (!peer.ephemeral) await new Promise((resolve) => setTimeout(resolve, 10));
    const verified = await Secure.verifyHello({
      authKey: this.credentials.authKey, hello, from: peerId, to: this.localUserId,
    });
    if (!verified) {
      this._emit('peer-rejected', { peerId });
      this._teardownPeer(peerId);
      return;
    }
    peer.peerEphemeral = verified.ephemeralRaw;
    peer.safety = await Secure.safetyNumber(this.credentials.identity.publicRaw, verified.identityRaw);
    peer.keys.set(0, await this._deriveKey(peerId, peer.ephemeral, verified.ephemeralRaw, 0));
    peer.ephemeral = null; // forward secrecy: the private key is not kept
    await this._send(peer, { type: 'profile', name: this.localUsername });
  }

  _deriveKey(peerId, ephemeral, peerPublicRaw, epoch) {
    const Secure = window.DropLinkSecure;
    const pair = [ephemeral.publicRaw, peerPublicRaw].map(Secure.toBase64Url).sort().join('.');
    const ids = [this.localUserId, peerId].sort().join('.');
    return Secure.deriveSessionKey(ephemeral.privateKey, peerPublicRaw, `${ids}|${pair}|${epoch}`);
  }

  _handleChunk(peerId, peer, chunk) {
    const transfer = peer.incomingTransfers.get(peer.activeIncomingTransfer);
    if (!transfer) return;
    transfer.chunks.push(chunk);
    transfer.bytesReceived += chunk.byteLength;

    const now = performance.now();
    if (now - transfer.lastEmit > PROGRESS_THROTTLE_MS || transfer.bytesReceived >= transfer.size) {
      transfer.lastEmit = now;
      const elapsedSec = (now - transfer.startTime) / 1000;
      this._emit('file-progress', {
        transferId: peer.activeIncomingTransfer,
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
      case 'profile': {
        // Names travel only inside the encrypted channel.
        peer.username = String(msg.name || 'Guest').slice(0, 32);
        peer.connected = true;
        this._emit('peer-connected', { peerId, username: peer.username, safety: peer.safety });
        break;
      }
      case 'rekey':
      case 'rekey-ack':
        await this._handleRekey(peerId, peer, msg);
        break;
      case 'rekey-please':
        if (this.localUserId < peerId) await this._startRekey(peer);
        break;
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
      case 'chat':
        this._emit('chat-message', {
          peerId,
          username: peer.username,
          text: String(msg.text),
          timestamp: msg.timestamp,
        });
        break;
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
