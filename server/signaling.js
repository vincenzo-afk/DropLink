/**
 * signaling.js
 * ------------
 * Thin message router sitting on top of the WebSocket server.
 *
 * This file NEVER touches file data. Its only job is:
 *   1. Room lifecycle (create / join / resume / leave)
 *   2. Relaying WebRTC signaling payloads (offer / answer / ICE candidates)
 *      between two browsers so they can open a direct DataChannel.
 *
 * All delivery goes through the store's publish/subscribe, so it behaves
 * the same on one server or across several instances.
 */

const { createStore } = require('./store');

const MAX_USERNAME_LENGTH = 32;
const ROOM_CODE_PATTERN = /^DL-[A-Z0-9]{5}$/;
const HEARTBEAT_MS = 30000;
// Room codes are short, so wrong guesses are rate limited per client.
const MAX_FAILED_JOINS = 10;
const FAILED_JOIN_WINDOW_MS = 60 * 1000;

function sanitizeUsername(raw) {
  const fallback = `Guest-${Math.floor(1000 + Math.random() * 9000)}`;
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().slice(0, MAX_USERNAME_LENGTH);
  return trimmed.length ? trimmed : fallback;
}

function send(ws, payload) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

function fail(ws, code, message) {
  send(ws, { type: 'error', code, message });
}

function clientAddress(req) {
  // x-real-ip is set by Vercel's edge and cannot be chosen by the client there.
  return (process.env.VERCEL && req.headers['x-real-ip']) || req.socket.remoteAddress || 'unknown';
}

function attachSignaling(wss, options = {}) {
  const store = options.store || createStore();
  // How long a dropped connection may take to come back before peers are told.
  const graceMs = options.graceMs ?? Number(process.env.RESUME_GRACE_MS || 8000);
  const failedJoins = new Map(); // address -> { count, resetAt }

  function isRateLimited(address) {
    const entry = failedJoins.get(address);
    return Boolean(entry && entry.resetAt > Date.now() && entry.count >= MAX_FAILED_JOINS);
  }

  function recordFailedJoin(address) {
    const entry = failedJoins.get(address);
    if (entry && entry.resetAt > Date.now()) entry.count += 1;
    else failedJoins.set(address, { count: 1, resetAt: Date.now() + FAILED_JOIN_WINDOW_MS });
  }

  async function enterRoom(ws, roomCode, userId, conn) {
    Object.assign(ws, { roomCode, userId, conn });
    ws.unsubscribe = await store.subscribe(roomCode, ({ to, except, payload }) => {
      if (to && to !== ws.userId) return;
      if (except && except === ws.userId) return;
      send(ws, payload);
    });
  }

  async function detach(ws) {
    const { roomCode, userId, conn, unsubscribe } = ws;
    Object.assign(ws, { roomCode: null, userId: null, conn: null, unsubscribe: null });
    if (unsubscribe) await unsubscribe();
    return { roomCode, userId, conn };
  }

  async function announceLeft(roomCode, userId, conn) {
    // With a conn id, this is a no-op if the member already reconnected.
    if (await store.leave(roomCode, userId, conn)) {
      await store.publish(roomCode, { except: userId, payload: { type: 'peer-left', userId } });
    }
  }

  async function leaveNow(ws) {
    if (!ws.roomCode) return;
    const { roomCode, userId } = await detach(ws);
    await announceLeft(roomCode, userId);
  }

  async function disconnect(ws) {
    if (!ws.roomCode) return;
    const { roomCode, userId, conn } = await detach(ws);
    setTimeout(() => {
      announceLeft(roomCode, userId, conn).catch((err) => console.error('DropLink:', err.message));
    }, graceMs).unref();
  }

  const handlers = {
    async 'create-room'(ws, msg) {
      await leaveNow(ws); // one room per socket
      const username = sanitizeUsername(msg.username);
      const { roomCode, userId, token, conn } = await store.create(username);
      ws.username = username;
      await enterRoom(ws, roomCode, userId, conn);
      send(ws, { type: 'room-created', roomCode, userId, token, username, peers: [] });
    },

    async 'join-room'(ws, msg) {
      await leaveNow(ws);
      if (isRateLimited(ws.address)) {
        return fail(ws, 'RATE_LIMITED', 'Too many wrong codes. Wait a minute and try again.');
      }
      const roomCode = typeof msg.roomCode === 'string' ? msg.roomCode.trim().toUpperCase() : '';
      if (!ROOM_CODE_PATTERN.test(roomCode)) {
        recordFailedJoin(ws.address);
        return fail(ws, 'INVALID_CODE', 'That room code doesn’t look right.');
      }
      const username = sanitizeUsername(msg.username);
      const result = await store.join(roomCode, username);
      if (result.error) {
        recordFailedJoin(ws.address);
        return fail(ws, result.error, 'That room doesn’t exist or has expired.');
      }
      const { userId, token, conn, peers } = result;
      ws.username = username;
      await enterRoom(ws, roomCode, userId, conn);
      send(ws, { type: 'room-joined', roomCode, userId, token, username, peers });
      await store.publish(roomCode, { except: userId, payload: { type: 'peer-joined', userId, username } });
    },

    // Reconnect after a dropped socket, keeping the same identity so the
    // existing peer-to-peer links are left alone.
    async resume(ws, msg) {
      await detach(ws);
      const { roomCode, userId, token } = msg;
      const valid = [roomCode, userId, token].every((v) => typeof v === 'string');
      const result = valid ? await store.resume(roomCode, userId, token) : null;
      if (!result) return fail(ws, 'RESUME_FAILED', 'This room session has expired.');
      ws.username = result.username;
      await enterRoom(ws, roomCode, userId, result.conn);
      send(ws, { type: 'resumed', peers: result.peers });
    },

    async signal(ws, msg) {
      if (!ws.roomCode || typeof msg.target !== 'string') return;
      await store.touch(ws.roomCode, ws.userId);
      await store.publish(ws.roomCode, {
        to: msg.target,
        payload: { type: 'signal', from: ws.userId, username: ws.username, data: msg.data },
      });
    },

    'leave-room': (ws) => leaveNow(ws),
  };

  wss.on('connection', (ws, req) => {
    Object.assign(ws, { isAlive: true, roomCode: null, userId: null, username: null });
    ws.address = clientAddress(req);
    let queue = Promise.resolve(); // handle each client's messages in order

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch (err) {
        msg = null;
      }
      queue = queue
        .then(() => {
          // JSON.parse accepts "null", numbers, arrays... only plain objects are messages.
          if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
            return fail(ws, 'BAD_JSON', 'Malformed message.');
          }
          if (!Object.hasOwn(handlers, msg.type)) return fail(ws, 'UNKNOWN_TYPE', 'Unknown message type.');
          return handlers[msg.type](ws, msg);
        })
        .catch((err) => {
          // Never let one bad message take down the whole signaling server.
          console.error('DropLink: error handling message', err.message);
          fail(ws, 'SERVER_ERROR', 'Something went wrong.');
        });
    });

    const onGone = () => {
      queue = queue.then(() => disconnect(ws)).catch((err) => console.error('DropLink:', err.message));
    };
    ws.on('close', onGone);
    ws.on('error', onGone);
  });

  const heartbeat = setInterval(() => {
    const now = Date.now();
    failedJoins.forEach((entry, address) => entry.resetAt < now && failedJoins.delete(address));
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) return ws.terminate(); // 'close' handles cleanup
      ws.isAlive = false;
      ws.ping();
      if (ws.roomCode) store.touch(ws.roomCode, ws.userId).catch(() => {});
    });
  }, HEARTBEAT_MS);
  heartbeat.unref();

  wss.on('close', () => clearInterval(heartbeat));
  return store;
}

module.exports = { attachSignaling };
