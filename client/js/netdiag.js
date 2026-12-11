/**
 * netdiag.js
 * ----------
 * Connection diagnostics: per-person ICE state, the kind of path in use
 * (local network, direct, relayed), IPv4/IPv6, round-trip time, estimated
 * bandwidth, loss and a simple quality rating, plus a self-test of what this
 * network allows and plain-language reasons for failed connections.
 * Polling stats also lets webrtc.js size its send buffer to the link.
 */
(function (root) {
  const PATH = { host: 'local network', srflx: 'direct (through NAT)', prflx: 'direct (through NAT)', relay: 'relayed (TURN)' };

  function rate({ rtt, loss }) {
    if (rtt == null) return null;
    if (rtt < 120 && (loss || 0) < 0.02) return 'good';
    if (rtt < 300 && (loss || 0) < 0.08) return 'fair';
    return 'poor';
  }

  const mbps = (bits) => (bits ? `${(bits / 1e6).toFixed(bits < 1e7 ? 1 : 0)} Mbit/s` : '—');

  function create({ link, media, nameOf, onQuality = () => {} }) {
    const $ = (id) => document.getElementById(id);
    const latest = new Map(); // peerId -> stats
    const failures = []; // { at, name, reason }

    async function poll() {
      const manager = link();
      if (!manager) return;
      let changed = false;
      for (const peerId of manager.peers.keys()) {
        const stats = await manager.stats(peerId).catch(() => null);
        if (!stats) continue;
        const call = await media()?.stats(peerId).catch(() => null);
        if (call) stats.media = call;
        if (stats.loss == null && latest.get(peerId)?.loss != null) stats.loss = latest.get(peerId).loss;
        stats.quality = rate(stats);
        if (latest.get(peerId)?.quality !== stats.quality) changed = true;
        latest.set(peerId, stats);
      }
      for (const peerId of latest.keys()) if (!manager.peers.has(peerId)) latest.delete(peerId);
      if (changed) onQuality();
      if ($('diagModal').classList.contains('is-open')) render();
    }

    function recordFailure(peerId, reason) {
      failures.unshift({ at: Date.now(), name: nameOf(peerId), reason });
      failures.length = Math.min(failures.length, 10);
      if ($('diagModal').classList.contains('is-open')) render();
    }

    function row(list, label, value) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      list.append(dt, dd);
    }

    function render() {
      const body = $('diagBody');
      body.replaceChildren();
      if (!latest.size) {
        const p = document.createElement('p');
        p.textContent = 'No one is connected yet.';
        body.append(p);
      }
      latest.forEach((s, peerId) => {
        const card = document.createElement('section');
        card.className = 'diag-card';
        const title = document.createElement('h4');
        title.textContent = `${nameOf(peerId)}${s.quality ? ` · ${s.quality}` : ''}`;
        const list = document.createElement('dl');
        row(list, 'Connection', `${s.connection} (ICE ${s.ice})`);
        row(list, 'Path', s.localType ? `${PATH[s.localType] || s.localType} ↔ ${PATH[s.remoteType] || s.remoteType}` : '—');
        row(list, 'Transport', s.protocol ? `${s.protocol.toUpperCase()}${s.ipv6 ? ' · IPv6' : ' · IPv4'}${s.relayOnly ? ' · relay fallback' : ''}` : '—');
        row(list, 'Round trip', s.rtt != null ? `${s.rtt} ms` : '—');
        row(list, 'Bandwidth estimate', mbps(s.bitrate));
        row(list, 'Packet loss', s.loss != null ? `${(s.loss * 100).toFixed(1)}%` : '—');
        row(list, 'Send window', s.bufferLimit ? `${(s.bufferLimit / 1048576).toFixed(1)} MB` : '—');
        row(list, 'Candidates', `this side: ${s.localTypes.join(', ') || 'none'}; theirs: ${s.remoteTypes.join(', ') || 'none'}`);
        if (s.media) row(list, 'Call audio', `${(s.media.loss * 100).toFixed(1)}% lost${s.media.jitter != null ? `, jitter ${s.media.jitter} ms` : ''}`);
        card.append(title, list);
        body.append(card);
      });
      if (failures.length) {
        const h = document.createElement('h4');
        h.textContent = 'Recent connection failures';
        const ul = document.createElement('ul');
        failures.forEach((f) => {
          const li = document.createElement('li');
          li.textContent = `${new Date(f.at).toLocaleTimeString()} · ${f.name}: ${f.reason}`;
          ul.append(li);
        });
        body.append(h, ul);
      }
    }

    /** Gather candidates on a throwaway connection to see what this network allows. */
    async function selfTest() {
      const out = $('diagTest');
      out.textContent = 'Testing this network…';
      const servers = root.DropLinkWebRTC.WebRTCManager.iceServers;
      const pc = new RTCPeerConnection({ iceServers: servers });
      const found = { host: 0, srflx: 0, relay: 0, ipv6: 0, tcp: 0 };
      pc.createDataChannel('probe');
      const done = new Promise((resolve) => {
        const timer = setTimeout(resolve, 5000);
        pc.onicecandidate = ({ candidate }) => {
          if (!candidate) return (clearTimeout(timer), resolve());
          if (candidate.type in found) found[candidate.type]++;
          if ((candidate.address || '').includes(':')) found.ipv6++;
          if (candidate.protocol === 'tcp') found.tcp++;
        };
      });
      await pc.setLocalDescription(await pc.createOffer());
      await done;
      pc.close();
      const hasTurn = servers.some((s) => [].concat(s.urls).some((u) => /^turns?:/.test(u)));
      const lines = [
        `Local addresses: ${found.host ? 'yes' : 'none'}${found.ipv6 ? ' (IPv6 available)' : ''}`,
        `Public address via STUN: ${found.srflx ? 'reachable' : servers.length ? 'not reachable (UDP may be blocked)' : 'STUN disabled'}`,
        `Relay (TURN): ${hasTurn ? (found.relay ? 'reachable' : 'configured but not reachable') : 'not configured'}`,
        found.srflx || found.relay
          ? 'Verdict: this network should connect to most people.'
          : 'Verdict: only people on the same local network can connect from here.',
      ];
      out.replaceChildren(...lines.map((text) => Object.assign(document.createElement('div'), { textContent: text })));
    }

    $('diagTestBtn').addEventListener('click', () => selfTest().catch(() => ($('diagTest').textContent = 'The test could not run.')));
    setInterval(poll, 3000);

    return {
      poll,
      render,
      recordFailure,
      quality: (peerId) => latest.get(peerId)?.quality || null,
      stats: (peerId) => latest.get(peerId) || null,
    };
  }

  root.DropLinkNetDiag = { create, rate };
})(window);
