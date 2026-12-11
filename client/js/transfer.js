/**
 * transfer.js
 * -----------
 * File transfer protocol, independent of the DOM and of WebRTC.
 *
 *   sender  -> file-offer                     receiver decides
 *   sender <-  file-accept {offset} | file-reject
 *   sender  -> binary chunks [id | offset | data]
 *   sender <-  file-ack {offset}              flow control window
 *   sender  -> file-end {hash}
 *   sender <-  file-verified {ok}             or file-accept {offset: 0} to retry
 *
 * Either side may send file-pause or file-cancel. Unfinished transfers
 * survive a lost connection and resume from the receiver's offset.
 *
 * `link` provides: send(peerId, msg), sendBytes(peerId, bytes),
 * maxPayload(peerId), buffered(peerId).
 */
(function (root) {
  const HEADER = 12; // u32 id + f64 offset
  const MIN_CHUNK = 16 * 1024;
  const WINDOW = 16 * 1024 * 1024; // unacknowledged bytes allowed per transfer
  const ACK_EVERY = 4 * 1024 * 1024;
  const PREHASH_LIMIT = 64 * 1024 * 1024; // hashed up front for duplicate detection
  const MAX_RETRIES = 2;
  const FINISHED = ['done', 'rejected', 'cancelled', 'failed'];

  async function hashFile(file, upTo = file.size, hasher = new root.DropLinkSha256()) {
    for (let offset = 0; offset < upTo; offset += 4 * 1024 * 1024) {
      const slice = file.slice(offset, Math.min(upTo, offset + 4 * 1024 * 1024));
      hasher.update(new Uint8Array(await slice.arrayBuffer()));
    }
    return hasher;
  }

  class TransferManager {
    constructor({ link, createSink, onChange = () => {}, onFile = () => {}, shouldAccept = () => false, maySend = () => true }) {
      Object.assign(this, { link, createSink, onChange, onFile, shouldAccept, maySend });
      this.records = new Map(); // key -> record
      this.nextId = Math.floor(Math.random() * 2 ** 30);
      this.inbox = new Map(); // peerId -> promise chain
      this.pumps = new Map(); // peerId -> { running, wake }
      this.priority = 0;
    }

    key(direction, peerId, id) {
      return `${direction}:${peerId}:${id}`;
    }

    changed(record) {
      this.onChange(record);
    }

    // ---- outgoing -------------------------------------------------------------
    async queue(file, path, peerIds) {
      const id = this.nextId++;
      const records = peerIds.map((peerId) => {
        const record = {
          key: this.key('out', peerId, id), direction: 'out', id, peerId, file, path,
          name: file.name, size: file.size, mime: file.type || 'application/octet-stream',
          state: 'preparing', offset: 0, acked: 0, priority: 0, chunk: MIN_CHUNK, speed: 0,
        };
        this.records.set(record.key, record);
        this.changed(record);
        return record;
      });
      const hash = file.size <= PREHASH_LIMIT ? (await hashFile(file)).hex() : null;
      for (const record of records) {
        if (record.state !== 'preparing') continue;
        record.hash = hash;
        this.offer(record);
      }
      return records;
    }

    offer(record) {
      record.state = 'offered';
      this.changed(record);
      const { id, name, path, size, mime, hash } = record;
      return this.link.send(record.peerId, { type: 'file-offer', id, name, path, size, mime, hash });
    }

    nextToSend(peerId) {
      let best = null;
      for (const r of this.records.values()) {
        if (r.direction !== 'out' || r.peerId !== peerId || r.state !== 'active') continue;
        if (r.offset - r.acked >= WINDOW) continue;
        if (!best || r.priority > best.priority || (r.priority === best.priority && r.id < best.id)) best = r;
      }
      return best;
    }

    /** One sender loop per peer, always serving the highest priority transfer. */
    async pump(peerId) {
      if (this.pumps.get(peerId)) return;
      this.pumps.set(peerId, true);
      try {
        for (let r = this.nextToSend(peerId); r; r = this.nextToSend(peerId)) await this.sendStep(r);
      } finally {
        this.pumps.delete(peerId);
      }
    }

    async sendStep(r) {
      if (r.offset >= r.size) {
        r.state = 'verifying';
        r.hash = r.hash || r.hasher.hex();
        this.changed(r);
        return this.link.send(r.peerId, { type: 'file-end', id: r.id, hash: r.hash });
      }
      const max = this.link.maxPayload(r.peerId) - HEADER;
      const size = Math.min(r.chunk, max, r.size - r.offset);
      const offset = r.offset;
      const data = new Uint8Array(await r.file.slice(offset, offset + size).arrayBuffer());
      if (r.state !== 'active' || r.offset !== offset) return; // paused, cancelled or rewound

      const frame = new Uint8Array(HEADER + data.length);
      const view = new DataView(frame.buffer);
      view.setUint32(0, r.id);
      view.setFloat64(4, offset);
      frame.set(data, HEADER);
      if (r.hasher) r.hasher.update(data);
      r.offset += data.length;
      await this.link.sendBytes(r.peerId, frame);

      // Congestion-aware sizing: grow while the channel drains, shrink when it backs up.
      const queued = this.link.buffered(r.peerId);
      if (queued < 512 * 1024) r.chunk = Math.min(max, r.chunk * 2);
      else if (queued > 3 * 1024 * 1024) r.chunk = Math.max(MIN_CHUNK, r.chunk >> 1);
      this.progress(r, r.offset);
    }

    progress(record, bytes) {
      const now = Date.now();
      if (!record.mark) record.mark = { time: now, bytes };
      const elapsed = now - record.mark.time;
      record.done = bytes;
      if (elapsed < 200 && bytes < record.size) return;
      if (elapsed > 0) record.speed = ((bytes - record.mark.bytes) / elapsed) * 1000;
      record.mark = { time: now, bytes };
      this.changed(record);
    }

    // ---- incoming messages ------------------------------------------------------
    /** Messages and chunks from one peer are processed strictly in order. */
    enqueue(peerId, task) {
      const next = (this.inbox.get(peerId) || Promise.resolve())
        .then(task)
        .catch((err) => console.warn('DropLink: transfer error', err));
      this.inbox.set(peerId, next);
      return next;
    }

    handle(peerId, msg) {
      return this.enqueue(peerId, () => this.onMessage(peerId, msg));
    }

    handleBytes(peerId, frame) {
      return this.enqueue(peerId, () => this.onChunk(peerId, frame));
    }

    async onMessage(peerId, msg) {
      if (msg.type === 'file-offer') return this.onOffer(peerId, msg);
      // `by` says who sent a pause/cancel, which picks the record on our side.
      const direction = ['file-accept', 'file-reject', 'file-ack', 'file-verified'].includes(msg.type) || msg.by === 'receiver' ? 'out' : 'in';
      const r = this.records.get(this.key(direction, peerId, msg.id));
      if (!r || FINISHED.includes(r.state)) return;

      switch (msg.type) {
        case 'file-accept': {
          const offset = Math.max(0, Math.min(r.size, Number(msg.offset) || 0));
          // The running hash must cover exactly the bytes before the new offset.
          if (!r.hash && (!r.hasher || offset !== r.offset)) r.hasher = await hashFile(r.file, offset);
          r.offset = r.acked = r.done = offset;
          r.mark = null;
          r.state = r.pausedByMe ? 'paused' : 'active';
          this.changed(r);
          this.pump(peerId);
          break;
        }
        case 'file-reject':
          this.finish(r, 'rejected');
          break;
        case 'file-ack':
          r.acked = Number(msg.offset) || 0;
          if (r.state === 'active') this.pump(peerId);
          break;
        case 'file-verified':
          this.finish(r, msg.ok ? 'done' : 'failed');
          break;
        case 'file-pause':
          r.pausedByPeer = Boolean(msg.on);
          this.applyPause(r);
          break;
        case 'file-cancel':
          await this.discard(r);
          this.finish(r, 'cancelled');
          break;
        case 'file-end':
          await this.complete(r, msg.hash);
          break;
        default:
          break;
      }
    }

    async onOffer(peerId, msg) {
      const key = this.key('in', peerId, msg.id);
      const existing = this.records.get(key);
      if (existing) {
        // Re-offered after a reconnect: carry on from what we already have.
        if (existing.state === 'waiting') {
          existing.state = existing.pausedByMe ? 'paused' : 'active';
          this.changed(existing);
          await this.link.send(peerId, { type: 'file-accept', id: msg.id, offset: existing.offset });
          if (existing.pausedByMe) await this.link.send(peerId, { type: 'file-pause', id: msg.id, on: true, by: 'receiver' });
        }
        return;
      }
      const r = {
        key, direction: 'in', id: msg.id, peerId,
        name: sanitizeFileName(msg.name), path: sanitizeRelativePath(msg.path),
        size: Number.isFinite(msg.size) && msg.size >= 0 ? msg.size : 0,
        mime: String(msg.mime || 'application/octet-stream'),
        hash: typeof msg.hash === 'string' ? msg.hash : null,
        state: 'offered', offset: 0, done: 0, acked: 0, retries: 0, speed: 0, priority: 0,
      };
      this.records.set(key, r);
      if (!this.maySend(peerId)) return this.reject(key);
      this.changed(r);
      if (this.shouldAccept(r)) await this.accept(key);
    }

    async onChunk(peerId, frame) {
      const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      const r = this.records.get(this.key('in', peerId, view.getUint32(0)));
      if (!r || !r.sink || FINISHED.includes(r.state)) return;
      const offset = view.getFloat64(4);
      const data = frame.subarray(HEADER);
      if (offset !== r.offset || offset + data.length > r.size) return; // stale or hostile
      try {
        await r.sink.write(data);
      } catch (err) {
        return this.cancel(r.key, 'failed'); // typically out of storage
      }
      r.hasher.update(data);
      r.offset += data.length;
      if (r.offset - r.acked >= ACK_EVERY) {
        r.acked = r.offset;
        this.link.send(peerId, { type: 'file-ack', id: r.id, offset: r.offset });
      }
      this.progress(r, r.offset);
    }

    async complete(r, expected) {
      const digest = r.hasher.hex();
      if (r.offset !== r.size || digest !== expected || (r.hash && r.hash !== digest)) {
        await this.discard(r);
        if (r.retries++ >= MAX_RETRIES) {
          await this.link.send(r.peerId, { type: 'file-verified', id: r.id, ok: false });
          return this.finish(r, 'failed');
        }
        return this.begin(r); // automatic retry from the start
      }
      const { blob, dispose } = await r.sink.close();
      r.sink = null;
      r.hash = digest;
      await this.link.send(r.peerId, { type: 'file-verified', id: r.id, ok: true });
      this.finish(r, 'done');
      this.onFile(r, blob, dispose);
    }

    finish(r, state) {
      r.state = state;
      r.speed = 0;
      r.file = r.hasher = null; // release file references promptly
      if (state === 'done') r.done = r.size;
      this.changed(r);
    }

    async discard(r) {
      if (r.sink) await r.sink.abort();
      r.sink = null;
    }

    // ---- user actions -------------------------------------------------------------
    async begin(r) {
      r.sink = await this.createSink(r);
      r.hasher = new root.DropLinkSha256();
      r.offset = r.acked = r.done = 0;
      r.mark = null;
      r.state = 'active';
      this.changed(r);
      await this.link.send(r.peerId, { type: 'file-accept', id: r.id, offset: 0 });
    }

    async accept(key) {
      const r = this.records.get(key);
      if (!r || r.direction !== 'in' || r.state !== 'offered') return;
      r.state = 'preparing';
      try {
        await this.begin(r);
      } catch (err) {
        await this.reject(key);
      }
    }

    async reject(key) {
      const r = this.records.get(key);
      if (!r || r.direction !== 'in' || FINISHED.includes(r.state)) return;
      await this.link.send(r.peerId, { type: 'file-reject', id: r.id });
      this.finish(r, 'rejected');
    }

    applyPause(r) {
      if (!['active', 'paused'].includes(r.state)) return;
      r.state = r.pausedByMe || r.pausedByPeer ? 'paused' : 'active';
      r.speed = 0;
      r.mark = null;
      this.changed(r);
      if (r.state === 'active' && r.direction === 'out') this.pump(r.peerId);
    }

    setPaused(key, on) {
      const r = this.records.get(key);
      if (!r || !['active', 'paused'].includes(r.state)) return;
      r.pausedByMe = on;
      this.applyPause(r);
      return this.link.send(r.peerId, { type: 'file-pause', id: r.id, on, by: r.direction === 'in' ? 'receiver' : 'sender' });
    }

    async cancel(key, state = 'cancelled') {
      const r = this.records.get(key);
      if (!r || FINISHED.includes(r.state)) return;
      const by = r.direction === 'in' ? 'receiver' : 'sender';
      this.finish(r, state);
      await this.discard(r);
      await this.link.send(r.peerId, { type: 'file-cancel', id: r.id, by });
    }

    prioritize(key) {
      const r = this.records.get(key);
      if (!r || r.direction !== 'out') return;
      r.priority = ++this.priority;
      this.changed(r);
    }

    // ---- connection lifecycle ---------------------------------------------------------
    peerLost(peerId) {
      for (const r of this.records.values()) {
        if (r.peerId !== peerId || FINISHED.includes(r.state)) continue;
        if (r.state === 'preparing' && r.direction === 'out') continue; // not offered yet
        // An incoming offer nobody accepted is simply offered again later.
        if (r.direction === 'in' && r.state === 'offered') this.records.delete(r.key);
        else r.state = 'waiting';
        r.speed = 0;
        this.changed(r);
      }
    }

    peerReady(peerId) {
      for (const r of this.records.values()) {
        if (r.direction === 'out' && r.peerId === peerId && r.state === 'waiting') this.offer(r);
      }
    }

    /** The peer left for good, or (direction 'in') reloaded and forgot its sends. */
    async peerGone(peerId, direction) {
      for (const r of Array.from(this.records.values())) {
        if (r.peerId !== peerId || FINISHED.includes(r.state)) continue;
        if (direction && r.direction !== direction) continue;
        await this.discard(r);
        this.finish(r, 'cancelled');
      }
    }
  }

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

  root.DropLinkTransfer = { TransferManager, sanitizeFileName, sanitizeRelativePath, FINISHED };
})(typeof window === 'undefined' ? globalThis : window);
