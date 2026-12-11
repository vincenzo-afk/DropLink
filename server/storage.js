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

module.exports = { memoryStorage };
