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
 * 'file-message' and 'bytes' (both consumed by transfer.js).
 */

const MAX_MESSAGE = 256 * 1024; // upper bound, if both browsers allow it
const FRAME_OVERHEAD = 30; // epoch, IV, kind, GCM tag
const MAX_BUFFERED_AMOUNT = 4 * 1024 * 1024; // pause sending above 4MB queued

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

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
      // We never renegotiate, so a second offer always means "start over".
      if (peer && (peer.pc.remoteDescription || peer.pc.signalingState !== 'stable')) {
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
  // Link used by the transfer engine
  // ---------------------------------------------------------------------

  send(peerId, message) {
    const peer = this.peers.get(peerId);
    return peer && peer.connected ? this._send(peer, message) : Promise.resolve();
  }

  async sendBytes(peerId, bytes) {
    const peer = this.peers.get(peerId);
    if (!peer || !peer.connected) return;
    if (peer.dc.bufferedAmount > MAX_BUFFERED_AMOUNT) await this._waitForBufferedAmountLow(peer.dc);
    await this._send(peer, bytes);
  }

  maxPayload(peerId) {
    const peer = this.peers.get(peerId);
    const limit = peer?.pc.sctp?.maxMessageSize || 64 * 1024;
    return Math.min(MAX_MESSAGE, limit) - FRAME_OVERHEAD;
  }

  buffered(peerId) {
    return this.peers.get(peerId)?.dc?.bufferedAmount || 0;
  }

  /** 'relay', 'local' or 'direct', from the ICE candidate pair in use. */
  async route(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer || !peer.connected) return null;
    const stats = await peer.pc.getStats();
    let pairId = null;
    stats.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId;
    });
    stats.forEach((s) => {
      if (!pairId && s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pairId = s.id;
    });
    const pair = pairId && stats.get(pairId);
    if (!pair) return null;
    const types = [pair.localCandidateId, pair.remoteCandidateId].map((id) => stats.get(id)?.candidateType);
    if (types.includes('relay')) return 'relay';
    return types.every((t) => t === 'host') ? 'local' : 'direct';
  }

  _waitForBufferedAmountLow(dc) {
    return new Promise((resolve) => {
      dc.bufferedAmountLowThreshold = 1 * 1024 * 1024;
      // Also resolve on close, or a vanished peer would stall the sender.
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
          if (frame.bytes) return this._emit('bytes', { peerId, bytes: frame.bytes });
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
        if (typeof msg.type === 'string' && msg.type.startsWith('file-')) this._emit('file-message', { peerId, msg });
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
