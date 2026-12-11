/**
 * signaling.js
 * ------------
 * WebSocket protocol on top of the room rules. This server is untrusted by
 * design: it never receives names, encryption secrets, passwords or content,
 * only opaque ids, invite tickets and WebRTC handshake data.
 */

const { createStorage } = require('./storage');
const { RoomService } = require('./rooms');
const { iceConfig } = require('./ice');

/** STUN and TURN servers, with fresh TURN credentials, for an admitted member. */
const ice = () => iceConfig(process.env, Date.now()).iceServers;

const ROOM_CODE_PATTERN = /^DL-[A-Z0-9]{5}$/;
const HEARTBEAT_MS = 30000;
const MAX_FAILED_JOINS = 10;
const FAILED_JOIN_WINDOW_MS = 60 * 1000;

const MESSAGES = {
  ROOM_NOT_FOUND: 'That room doesn’t exist or has expired.',
  INVITE_INVALID: 'This invitation is invalid, expired or already used.',
  ROOM_LOCKED: 'The owner has locked this room.',
  RATE_LIMITED: 'Too many failed attempts. Wait a minute and try again.',
  RESUME_FAILED: 'This room session has expired.',
  NOT_OWNER: 'Only the room owner can do that.',
  NOT_ALLOWED: 'You don\u2019t have permission to do that.',
  BLOCKED: 'You were blocked from this room.',
  ROOM_FULL: 'This room is full.',
};

function send(ws, payload) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

function fail(ws, code, message = MESSAGES[code] || 'Something went wrong.') {
  send(ws, { type: 'error', code, message });
}

function clientAddress(req) {
  return (process.env.VERCEL && req.headers['x-real-ip']) || req.socket.remoteAddress || 'unknown';
}

function attachSignaling(wss, options = {}) {
  const storage = options.storage || createStorage();
  const rooms = new RoomService(storage);
  const graceMs = options.graceMs ?? Number(process.env.RESUME_GRACE_MS || 8000);
  const failedJoins = new Map();
  const log = (err) => console.error('DropLink:', err.message);

  const isRateLimited = (address) => {
    const entry = failedJoins.get(address);
    return Boolean(entry && entry.resetAt > Date.now() && entry.count >= MAX_FAILED_JOINS);
  };

  const recordFailedJoin = (address) => {
    const entry = failedJoins.get(address);
    if (entry && entry.resetAt > Date.now()) entry.count += 1;
    else failedJoins.set(address, { count: 1, resetAt: Date.now() + FAILED_JOIN_WINDOW_MS });
  };

  const broadcast = (code, payload, except) => storage.publish(code, { except, payload });
  const direct = (code, to, payload) => storage.publish(code, { to, payload });

  async function detach(ws) {
    const { roomCode, userId, conn, unsubscribe } = ws;
    clearTimeout(ws.expiry);
    Object.assign(ws, { roomCode: null, userId: null, conn: null, unsubscribe: null, pending: false });
    if (unsubscribe) await unsubscribe();
    return { roomCode, userId, conn };
  }

  /** Each connection enforces the room's lifetime, whichever instance it is on. */
  function scheduleExpiry(ws, policy) {
    clearTimeout(ws.expiry);
    if (!policy || !policy.expiresAt) return;
    ws.expiry = setTimeout(() => {
      send(ws, { type: 'room-destroyed', reason: 'expired' });
      detach(ws).catch(log);
    }, Math.max(0, policy.expiresAt - Date.now()));
    ws.expiry.unref();
  }

  async function attach(ws, roomCode, userId, conn, pending, policy) {
    await detach(ws);
    Object.assign(ws, { roomCode, userId, conn, pending });
    ws.unsubscribe = await storage.subscribe(roomCode, ({ to, except, payload }) => {
      if (to ? to !== ws.userId : ws.pending && payload.type !== 'room-destroyed') return;
      if (except && except === ws.userId) return;
      if (payload.type === 'approved') ws.pending = false;
      send(ws, payload);
      if (payload.policy) scheduleExpiry(ws, payload.policy);
      if (payload.type === 'kicked') return detach(ws).catch(log);
      if (payload.type === 'room-destroyed' || payload.type === 'denied') detach(ws).catch(log);
    });
    scheduleExpiry(ws, policy);
  }

  async function announceDeparture(roomCode, userId, conn) {
    const result = await rooms.leave(roomCode, userId, conn);
    if (!result.removed) return;
    if (result.wasPending) return direct(roomCode, result.owner, { type: 'request-withdrawn', userId });
    await broadcast(roomCode, { type: 'peer-left', userId }, userId);
    if (result.ownerChanged) await broadcast(roomCode, { type: 'owner-changed', owner: result.owner });
  }

  async function leaveNow(ws) {
    if (!ws.roomCode) return;
    const { roomCode, userId } = await detach(ws);
    await announceDeparture(roomCode, userId);
  }

  async function disconnect(ws) {
    if (!ws.roomCode) return;
    const { roomCode, userId, conn } = await detach(ws);
    setTimeout(() => announceDeparture(roomCode, userId, conn).catch(log), graceMs).unref();
  }

  /** Reply with the error if the room service refused. */
  const refused = (ws, result) => {
    if (result.error) fail(ws, result.error);
    return Boolean(result.error);
  };

  const handlers = {
    async 'create-room'(ws, msg) {
      await leaveNow(ws);
      const { roomCode, userId, token, conn, policy } = await rooms.create(msg.device);
      await attach(ws, roomCode, userId, conn, false);
      const roster = { [userId]: { perms: { send: true, chat: true, invite: true }, guest: false } };
      send(ws, { type: 'room-created', roomCode, userId, token, owner: userId, peers: [], policy, roster, ice: ice() });
    },

    async 'join-room'(ws, msg) {
      await leaveNow(ws);
      if (isRateLimited(ws.address)) return fail(ws, 'RATE_LIMITED');
      const roomCode = typeof msg.roomCode === 'string' ? msg.roomCode.trim().toUpperCase() : '';
      const result = ROOM_CODE_PATTERN.test(roomCode)
        ? await rooms.join(roomCode, msg.ticket, msg.intro, msg.device)
        : { error: 'INVITE_INVALID' };
      if (result.error) {
        if (result.error !== 'ROOM_FULL') recordFailedJoin(ws.address);
        return fail(ws, result.error);
      }
      const { userId, token, conn, owner, pending, peers, policy, roster, guest } = result;
      await attach(ws, roomCode, userId, conn, Boolean(pending), policy);
      if (pending) {
        send(ws, { type: 'waiting-approval', roomCode, userId, token });
        return direct(roomCode, owner, { type: 'join-request', userId, intro: String(msg.intro || '').slice(0, 600) });
      }
      send(ws, { type: 'room-joined', roomCode, userId, token, owner, peers, policy, roster, guest, ice: ice() });
      await broadcast(roomCode, { type: 'peer-joined', userId, member: roster[userId] }, userId);
    },

    async resume(ws, msg) {
      const { roomCode, userId, token, fresh } = msg;
      if (![roomCode, userId, token].every((v) => typeof v === 'string')) return fail(ws, 'RESUME_FAILED');
      const result = await rooms.resume(roomCode, userId, token);
      if (result.error) return fail(ws, 'RESUME_FAILED');
      const { conn, pending, owner, policy, peers, requests, roster } = result;
      await attach(ws, roomCode, userId, conn, pending, policy);
      send(ws, pending ? { type: 'waiting-approval', roomCode, userId, token } : { type: 'resumed', roomCode, userId, token, owner, policy, peers, requests, roster, ice: ice() });
      // The page reloaded: peers must discard the old link and expect a new one.
      if (fresh && !pending) await broadcast(roomCode, { type: 'peer-reset', userId }, userId);
    },

    /** Fresh TURN credentials before the old ones expire. Members only. */
    async 'ice-refresh'(ws) {
      if (!ws.roomCode || ws.pending) return;
      const { isMember } = await rooms.touch(ws.roomCode, ws.userId);
      if (isMember) send(ws, { type: 'ice', ice: ice() });
    },

    async signal(ws, msg) {
      if (!ws.roomCode || ws.pending || typeof msg.target !== 'string') return;
      const { isMember } = await rooms.touch(ws.roomCode, ws.userId);
      if (isMember) await direct(ws.roomCode, msg.target, { type: 'signal', from: ws.userId, data: msg.data });
    },

    async 'create-invite'(ws, msg) {
      if (!ws.roomCode) return;
      const result = await rooms.createInvite(ws.roomCode, ws.userId, msg);
      if (!refused(ws, result)) send(ws, { type: 'invite', ...result });
    },

    async 'set-policy'(ws, msg) {
      if (!ws.roomCode) return;
      const result = await rooms.setPolicy(ws.roomCode, ws.userId, msg);
      if (!refused(ws, result)) await broadcast(ws.roomCode, { type: 'policy', policy: result.policy });
    },

    async decide(ws, msg) {
      if (!ws.roomCode || typeof msg.userId !== 'string') return;
      const result = await rooms.decide(ws.roomCode, ws.userId, msg.userId, msg.approve === true);
      if (refused(ws, result)) return;
      if (!result.approved) return direct(ws.roomCode, msg.userId, { type: 'denied' });
      const { peers, owner, policy, roster, guest } = result;
      await direct(ws.roomCode, msg.userId, { type: 'approved', peers, owner, policy, roster, guest, ice: ice() });
      await broadcast(ws.roomCode, { type: 'peer-joined', userId: msg.userId, member: roster[msg.userId] }, msg.userId);
    },

    async 'set-permissions'(ws, msg) {
      if (!ws.roomCode || typeof msg.userId !== 'string') return;
      const result = await rooms.setPermissions(ws.roomCode, ws.userId, msg.userId, msg.perms);
      if (!refused(ws, result)) {
        await broadcast(ws.roomCode, { type: 'permissions', userId: msg.userId, perms: result.perms });
      }
    },

    async kick(ws, msg) {
      if (!ws.roomCode || typeof msg.userId !== 'string') return;
      const { roomCode, userId } = ws;
      const result = await rooms.kick(roomCode, userId, msg.userId, msg.block === true);
      if (refused(ws, result)) return;
      await direct(roomCode, msg.userId, { type: 'kicked', blocked: msg.block === true });
      await broadcast(roomCode, { type: 'peer-left', userId: msg.userId, kicked: true }, msg.userId);
    },

    async 'destroy-room'(ws) {
      if (!ws.roomCode) return;
      const { roomCode, userId } = ws;
      const result = await rooms.destroy(roomCode, userId);
      if (!refused(ws, result)) await broadcast(roomCode, { type: 'room-destroyed' });
    },

    'leave-room': (ws) => leaveNow(ws),
  };

  wss.on('connection', (ws, req) => {
    Object.assign(ws, { isAlive: true, roomCode: null, userId: null, pending: false });
    ws.address = clientAddress(req);
    let queue = Promise.resolve(); // one client's messages are handled in order

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg = null;
      try {
        msg = JSON.parse(raw);
      } catch (err) {
        /* reported below */
      }
      queue = queue
        .then(() => {
          if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return fail(ws, 'BAD_JSON', 'Malformed message.');
          if (!Object.hasOwn(handlers, msg.type)) return fail(ws, 'UNKNOWN_TYPE', 'Unknown message type.');
          return handlers[msg.type](ws, msg);
        })
        .catch((err) => {
          log(err);
          fail(ws, 'SERVER_ERROR');
        });
    });

    const onGone = () => {
      queue = queue.then(() => disconnect(ws)).catch(log);
    };
    ws.on('close', onGone);
    ws.on('error', onGone);
  });

  const heartbeat = setInterval(() => {
    const now = Date.now();
    failedJoins.forEach((entry, address) => entry.resetAt < now && failedJoins.delete(address));
    storage.sweep();
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) return ws.terminate();
      ws.isAlive = false;
      ws.ping();
      if (ws.roomCode) rooms.touch(ws.roomCode, ws.userId).catch(log);
    });
  }, HEARTBEAT_MS);
  heartbeat.unref();
  wss.on('close', () => clearInterval(heartbeat));

  return storage;
}

module.exports = { attachSignaling };
