/**
 * store.js
 * --------
 * Where room membership lives. Locally (and on any single long-running
 * server) that is process memory. On serverless hosts such as Vercel, two
 * visitors can land on different instances, so when REDIS_URL / KV_URL is
 * set, membership and signaling relay go through Redis instead.
 *
 * Only room codes, display names and WebRTC handshake data ever pass
 * through here, and everything expires on its own.
 */

const crypto = require('crypto');
const memory = require('./roomManager');

const EMPTY_TTL_S = 120; // empty room grace period
const ROOM_TTL_S = 2 * 60 * 60; // safety net if an instance dies
const STALE_MEMBER_MS = 90 * 1000; // missed ~3 heartbeats

function memoryStore() {
  const listeners = new Map(); // roomCode -> Set<handler>
  return {
    create: async (username) => memory.createRoom(username),
    join: async (code, username) => memory.joinRoom(code, username),
    resume: async (code, userId, token) => memory.resume(code, userId, token),
    leave: async (code, userId, conn) => memory.leaveRoom(code, userId, conn),
    touch: async (code) => memory.touchRoom(code),
    async publish(code, envelope) {
      (listeners.get(code) || []).forEach((handler) => handler(envelope));
    },
    async subscribe(code, handler) {
      if (!listeners.has(code)) listeners.set(code, new Set());
      listeners.get(code).add(handler);
      return async () => {
        const set = listeners.get(code);
        if (!set) return;
        set.delete(handler);
        if (!set.size) listeners.delete(code);
      };
    },
    stats: async () => ({ rooms: memory.getRoomCount(), users: memory.getActiveUserCount() }),
    shared: false,
  };
}

function redisStore(redis) {
  const subscriber = redis.duplicate();
  const handlers = new Map(); // channel -> Set<handler>
  subscriber.on('message', (channel, raw) => {
    (handlers.get(channel) || []).forEach((handler) => handler(JSON.parse(raw)));
  });
  redis.on('error', (err) => console.error('DropLink: redis', err.message));
  subscriber.on('error', (err) => console.error('DropLink: redis', err.message));

  const key = (code) => `dl:room:${code}`;
  const channel = (code) => `dl:events:${code}`;

  async function members(code) {
    const all = await redis.hgetall(key(code));
    const live = [];
    for (const [userId, raw] of Object.entries(all)) {
      if (userId === '_') continue; // placeholder keeping an empty room alive
      const info = JSON.parse(raw);
      if (Date.now() - info.seen > STALE_MEMBER_MS) await redis.hdel(key(code), userId);
      else live.push({ userId, ...info });
    }
    return live;
  }

  async function put(code, userId, info) {
    await redis.hset(key(code), userId, JSON.stringify({ ...info, seen: Date.now() }));
    await redis.expire(key(code), ROOM_TTL_S);
  }

  const newMember = (username) => ({
    username,
    token: crypto.randomUUID(),
    conn: crypto.randomUUID(),
  });

  return {
    async create(username) {
      let code;
      do code = memory.generateRoomCode();
      while (!(await redis.hsetnx(key(code), '_', '1')));
      const userId = crypto.randomUUID();
      const member = newMember(username);
      await put(code, userId, member);
      return { roomCode: code, userId, token: member.token, conn: member.conn };
    },
    async join(code, username) {
      if (!(await redis.exists(key(code)))) return { error: 'ROOM_NOT_FOUND' };
      const peers = (await members(code)).map((m) => ({ userId: m.userId, username: m.username }));
      const userId = crypto.randomUUID();
      const member = newMember(username);
      await put(code, userId, member);
      return { userId, token: member.token, conn: member.conn, peers };
    },
    async resume(code, userId, token) {
      const raw = await redis.hget(key(code), userId);
      if (!raw) return null;
      const info = JSON.parse(raw);
      if (info.token !== token) return null;
      const conn = crypto.randomUUID();
      await put(code, userId, { ...info, conn });
      const peers = (await members(code))
        .filter((m) => m.userId !== userId)
        .map((m) => ({ userId: m.userId, username: m.username }));
      return { username: info.username, conn, peers };
    },
    async leave(code, userId, conn) {
      const raw = await redis.hget(key(code), userId);
      if (!raw || (conn && JSON.parse(raw).conn !== conn)) return false;
      await redis.hdel(key(code), userId);
      if (!(await members(code)).length) await redis.expire(key(code), EMPTY_TTL_S);
      return true;
    },
    async touch(code, userId) {
      const raw = await redis.hget(key(code), userId);
      if (raw) await put(code, userId, JSON.parse(raw));
    },
    publish: (code, envelope) => redis.publish(channel(code), JSON.stringify(envelope)),
    async subscribe(code, handler) {
      const name = channel(code);
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(handler);
      await subscriber.subscribe(name);
      return async () => {
        const set = handlers.get(name);
        if (!set) return;
        set.delete(handler);
        if (!set.size) {
          handlers.delete(name);
          await subscriber.unsubscribe(name);
        }
      };
    },
    stats: async () => ({}),
    shared: true,
  };
}

function createStore() {
  const url = process.env.REDIS_URL || process.env.KV_URL;
  if (!url) return memoryStore();
  const Redis = require('ioredis');
  return redisStore(new Redis(url));
}

module.exports = { createStore, memoryStore, redisStore };
