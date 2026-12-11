/**
 * storage.js
 * ----------
 * Two interchangeable backends with the same small interface: process memory
 * for a single server, Redis when REDIS_URL / KV_URL is set (serverless).
 */

function memoryStorage() {
  const rooms = new Map(); // code -> { room, expiresAt }
  const listeners = new Map();
  const queues = new Map(); // code -> promise chain acting as a mutex

  const live = (code) => {
    const entry = rooms.get(code);
    if (entry && entry.expiresAt <= Date.now()) rooms.delete(code);
    return rooms.get(code);
  };

  return {
    shared: false,
    async get(code) {
      const entry = live(code);
      return entry ? structuredClone(entry.room) : null;
    },
    async set(code, room, ttlSeconds) {
      rooms.set(code, { room: structuredClone(room), expiresAt: Date.now() + ttlSeconds * 1000 });
    },
    async del(code) {
      rooms.delete(code);
    },
    lock(code, task) {
      const result = (queues.get(code) || Promise.resolve()).then(task);
      const tail = result.catch(() => {}).then(() => queues.get(code) === tail && queues.delete(code));
      queues.set(code, tail);
      return result;
    },
    sweep() {
      for (const code of rooms.keys()) live(code);
    },
    count: () => rooms.size,
    async publish(code, envelope) {
      (listeners.get(code) || []).forEach((handler) => handler(envelope));
    },
    async subscribe(code, handler) {
      if (!listeners.has(code)) listeners.set(code, new Set());
      listeners.get(code).add(handler);
      return async () => {
        const set = listeners.get(code);
        if (set && set.delete(handler) && !set.size) listeners.delete(code);
      };
    },
  };
}

function redisStorage(redis) {
  const subscriber = redis.duplicate();
  const handlers = new Map();
  const key = (code) => `dl:v2:room:${code}`;
  const channel = (code) => `dl:v2:events:${code}`;
  const report = (err) => console.error('DropLink: redis', err.message);
  redis.on('error', report);
  subscriber.on('error', report);
  subscriber.on('message', (name, raw) => {
    (handlers.get(name) || []).forEach((handler) => handler(JSON.parse(raw)));
  });

  return {
    shared: true,
    async get(code) {
      const raw = await redis.get(key(code));
      return raw ? JSON.parse(raw) : null;
    },
    async set(code, room, ttlSeconds) {
      await redis.set(key(code), JSON.stringify(room), 'EX', ttlSeconds);
    },
    async del(code) {
      await redis.del(key(code));
    },
    // Short distributed lock, so a one-time invite cannot be used twice.
    async lock(code, task) {
      const name = `dl:v2:lock:${code}`;
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await redis.set(name, '1', 'PX', 5000, 'NX')) {
          try {
            return await task();
          } finally {
            await redis.del(name);
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      throw new Error('room busy');
    },
    sweep() {},
    count: () => undefined,
    publish: (code, envelope) => redis.publish(channel(code), JSON.stringify(envelope)),
    async subscribe(code, handler) {
      const name = channel(code);
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(handler);
      await subscriber.subscribe(name);
      return async () => {
        const set = handlers.get(name);
        if (set && set.delete(handler) && !set.size) {
          handlers.delete(name);
          await subscriber.unsubscribe(name);
        }
      };
    },
  };
}

function createStorage() {
  const url = process.env.REDIS_URL || process.env.KV_URL;
  if (!url) return memoryStorage();
  const Redis = require('ioredis');
  return redisStorage(new Redis(url));
}

module.exports = { memoryStorage, redisStorage, createStorage };
