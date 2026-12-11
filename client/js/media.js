/**
 * media.js
 * --------
 * Audio calls and screen sharing. Each pair of browsers gets a second
 * RTCPeerConnection for media. Its offers, answers and ICE candidates travel
 * inside the already-authenticated, encrypted data channel, never through the
 * signaling server, so the DTLS fingerprints that key the SRTP media are
 * vouched for end to end and the server cannot sit in the middle.
 *
 * Wire messages: call-join, call-here, call-leave, call-screen {on},
 * call-sdp {description}, call-ice {candidate}.
 */
(function (root) {
  function create({ link, selfId, nameOf, toast, notify = () => {}, onChange = () => {} }) {
    const $ = (id) => document.getElementById(id);
    const sessions = new Map(); // peerId -> { pc, polite, makingOffer, ignoreOffer, senders, tiles }
    const members = new Set(); // peers currently in the call
    const sharers = new Set(); // peers currently sharing a screen
    let mic = null; // MediaStream while in the call
    let screen = null; // MediaStream while sharing
    let muted = false;
    const offers = new Map(); // peerId -> recent offer times, to stop renegotiation floods

    /**
     * Another browser only reaches our speakers while we are in the call with it,
     * and only shows a screen it has announced. Anything else it sends is held silently.
     */
    function applyGates() {
      sessions.forEach((s, peerId) => {
        if (s.audio) s.audio.muted = !(mic && members.has(peerId));
        if (s.remoteVideo && sharers.has(peerId) && !s.video) showTile(peerId, s, s.remoteVideo);
        if (s.video && !sharers.has(peerId)) hideTile(s);
      });
    }

    function tooManyOffers(peerId) {
      const now = Date.now();
      const times = (offers.get(peerId) || []).filter((t) => now - t < 10000);
      times.push(now);
      offers.set(peerId, times);
      return times.length > 20;
    }

    const send = (peerId, msg) => link().send(peerId, msg);
    const broadcast = (msg) => link().broadcast(msg);
    const connected = () => Array.from(link().peers.entries()).filter(([, p]) => p.connected).map(([id]) => id);

    function session(peerId) {
      if (sessions.has(peerId)) return sessions.get(peerId);
      const pc = new RTCPeerConnection({ iceServers: root.DropLinkWebRTC.WebRTCManager.iceServers });
      const s = { pc, polite: selfId() > peerId, makingOffer: false, ignoreOffer: false, senders: {}, audio: null, video: null };
      sessions.set(peerId, s);
      pc.onicecandidate = ({ candidate }) => candidate && send(peerId, { type: 'call-ice', candidate: candidate.toJSON() });
      pc.onnegotiationneeded = async () => {
        try {
          s.makingOffer = true;
          await pc.setLocalDescription();
          send(peerId, { type: 'call-sdp', description: pc.localDescription.toJSON() });
        } catch (err) {
          console.warn('DropLink: media negotiation failed', err);
        } finally {
          s.makingOffer = false;
        }
      };
      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'failed') pc.restartIce();
      };
      pc.ontrack = ({ track, streams }) => {
        const stream = streams[0] || new MediaStream([track]);
        if (track.kind === 'audio') {
          s.audio?.remove();
          s.audio = document.createElement('audio');
          s.audio.autoplay = true;
          s.audio.srcObject = stream;
          $('callAudio').append(s.audio);
        } else {
          s.remoteVideo = stream;
        }
        applyGates();
        stream.onremovetrack = () => {
          if (track.kind === 'audio') {
            s.audio?.remove();
            s.audio = null;
          } else {
            s.remoteVideo = null;
            hideTile(s);
          }
        };
        track.onended = stream.onremovetrack;
      };
      return s;
    }

    function showTile(peerId, s, stream) {
      hideTile(s);
      const tile = document.createElement('figure');
      tile.className = 'stage-tile';
      const video = document.createElement('video');
      video.autoplay = true;
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      const caption = document.createElement('figcaption');
      caption.textContent = `${nameOf(peerId)}'s screen`;
      const full = document.createElement('button');
      full.type = 'button';
      full.className = 'link-btn';
      full.textContent = 'Full screen';
      full.addEventListener('click', () => video.requestFullscreen?.());
      caption.append(' ', full);
      tile.append(video, caption);
      $('stageTiles').append(tile);
      s.video = tile;
      updateStage();
    }

    function hideTile(s) {
      s.video?.remove();
      s.video = null;
      updateStage();
    }

    function updateStage() {
      $('stage').hidden = !$('stageTiles').childElementCount;
    }

    /** Add or remove our tracks on one peer's media link to match the current state. */
    function sync(peerId) {
      const wantAudio = Boolean(mic) && members.has(peerId);
      const wantVideo = Boolean(screen);
      if (!wantAudio && !wantVideo && !sessions.has(peerId)) return;
      const s = session(peerId);
      const apply = (kind, want, stream) => {
        const sender = s.senders[kind];
        const track = stream?.getTracks().find((t) => t.kind === kind);
        if (want && track && !sender) s.senders[kind] = s.pc.addTrack(track, stream);
        else if (want && track && sender.track !== track) sender.replaceTrack(track);
        else if (!want && sender) {
          s.pc.removeTrack(sender);
          delete s.senders[kind];
        }
      };
      apply('audio', wantAudio, mic);
      apply('video', wantVideo, screen);
    }

    async function handle(peerId, msg) {
      switch (msg.type) {
        case 'call-join':
        case 'call-here': {
          const fresh = !members.has(peerId);
          members.add(peerId);
          if (msg.type === 'call-join') {
            if (mic) send(peerId, { type: 'call-here' });
            else if (fresh) notify('call', `${nameOf(peerId)} is in a call`, 'Join from the chat panel.');
          }
          sync(peerId);
          break;
        }
        case 'call-leave':
          members.delete(peerId);
          sync(peerId);
          break;
        case 'call-screen':
          if (msg.on) sharers.add(peerId);
          else {
            sharers.delete(peerId);
            const s = sessions.get(peerId);
            if (s) hideTile(s);
          }
          break;
        case 'call-sdp': {
          const description = msg.description;
          if (!description || !['offer', 'answer'].includes(description.type) || typeof description.sdp !== 'string') return;
          if (description.sdp.length > 100000) return;
          if (description.type === 'offer') {
            // Only negotiate with someone we are in a call with, who is sharing a screen, or already linked.
            if (!(mic || sharers.has(peerId) || sessions.has(peerId)) || tooManyOffers(peerId)) return;
          } else if (!sessions.has(peerId)) return;
          const s = session(peerId);
          const collision = description.type === 'offer' && (s.makingOffer || s.pc.signalingState !== 'stable');
          s.ignoreOffer = !s.polite && collision;
          if (s.ignoreOffer) return;
          await s.pc.setRemoteDescription(description);
          if (description.type === 'offer') {
            await s.pc.setLocalDescription();
            send(peerId, { type: 'call-sdp', description: s.pc.localDescription.toJSON() });
          }
          break;
        }
        case 'call-ice': {
          const s = sessions.get(peerId);
          if (!s || !msg.candidate) return;
          try {
            await s.pc.addIceCandidate(msg.candidate);
          } catch (err) {
            if (!s.ignoreOffer) console.warn('DropLink: media candidate rejected', err);
          }
          break;
        }
        default:
          return;
      }
      applyGates();
      onChange();
      render();
    }

    async function join() {
      if (mic) return;
      try {
        mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      } catch {
        toast('Microphone access was refused, so the call could not start.', 'error');
        return;
      }
      muted = false;
      broadcast({ type: 'call-join' });
      members.forEach(sync);
      applyGates();
      render();
      onChange();
    }

    function leave() {
      if (!mic) return;
      broadcast({ type: 'call-leave' });
      mic.getTracks().forEach((t) => t.stop());
      mic = null;
      sessions.forEach((s, peerId) => sync(peerId));
      applyGates();
      render();
      onChange();
    }

    function toggleMute() {
      if (!mic) return;
      muted = !muted;
      mic.getAudioTracks().forEach((t) => (t.enabled = !muted));
      render();
    }

    async function toggleScreen() {
      if (screen) return stopScreen();
      if (!connected().length) return toast('No one is connected yet.', 'error');
      try {
        screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      } catch {
        return toast('Screen sharing was cancelled.', 'error');
      }
      screen.getVideoTracks()[0].addEventListener('ended', stopScreen);
      broadcast({ type: 'call-screen', on: true });
      connected().forEach(sync);
      render();
    }

    function stopScreen() {
      if (!screen) return;
      screen.getTracks().forEach((t) => t.stop());
      screen = null;
      broadcast({ type: 'call-screen', on: false });
      sessions.forEach((s, peerId) => sync(peerId));
      render();
    }

    /** A newly connected peer learns what we are doing. */
    function peerConnected(peerId) {
      if (mic) send(peerId, { type: 'call-join' });
      if (screen) {
        send(peerId, { type: 'call-screen', on: true });
        sync(peerId);
      }
    }

    function peerLeft(peerId) {
      const s = sessions.get(peerId);
      if (s) {
        s.pc.close();
        s.audio?.remove();
        hideTile(s);
        sessions.delete(peerId);
      }
      members.delete(peerId);
      sharers.delete(peerId);
      offers.delete(peerId);
      render();
      onChange();
    }

    /** Media quality for diagnostics: loss and jitter of what we receive. */
    async function stats(peerId) {
      const s = sessions.get(peerId);
      if (!s) return null;
      const report = await s.pc.getStats();
      let lost = 0;
      let received = 0;
      let jitter = null;
      report.forEach((r) => {
        if (r.type === 'inbound-rtp') {
          lost += r.packetsLost || 0;
          received += r.packetsReceived || 0;
          if (r.jitter != null) jitter = Math.round(r.jitter * 1000);
        }
      });
      return { packetsLost: lost, packetsReceived: received, loss: received + lost ? lost / (received + lost) : 0, jitter };
    }

    function render() {
      const callBtn = $('callBtn');
      callBtn.textContent = mic ? 'Leave call' : members.size ? `Join call (${members.size})` : 'Start call';
      callBtn.classList.toggle('btn--danger', Boolean(mic));
      $('muteBtn').hidden = !mic;
      $('muteBtn').textContent = muted ? 'Unmute' : 'Mute';
      $('muteBtn').setAttribute('aria-pressed', String(muted));
      $('shareBtn').textContent = screen ? 'Stop sharing' : 'Share screen';
      $('shareBtn').setAttribute('aria-pressed', String(Boolean(screen)));
      const status = [];
      if (mic) status.push(`In call with ${members.size} ${members.size === 1 ? 'person' : 'people'}`);
      if (screen) status.push('sharing your screen');
      $('callStatus').textContent = status.join(' · ');
    }

    $('callBtn').addEventListener('click', () => (mic ? leave() : join()));
    $('muteBtn').addEventListener('click', toggleMute);
    $('shareBtn').addEventListener('click', toggleScreen);
    if (!navigator.mediaDevices?.getDisplayMedia) $('shareBtn').hidden = true;
    render();

    return {
      handle,
      peerConnected,
      peerLeft,
      stats,
      join,
      leave,
      toggleMute,
      toggleScreen,
      inCall: (peerId) => members.has(peerId),
      isSharing: (peerId) => sharers.has(peerId),
      active: () => Boolean(mic),
      wipe() {
        leave();
        stopScreen();
        Array.from(sessions.keys()).forEach(peerLeft);
      },
    };
  }

  root.DropLinkMedia = { create };
})(window);
