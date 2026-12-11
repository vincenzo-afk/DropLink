/**
 * rooms.js
 * --------
 * Room rules, independent of transport and storage. A room record holds only
 * opaque ids, hashed invite tickets and sealed blobs: no names, no keys.
 */

const crypto = require('crypto');

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_TTL_S = 2 * 60 * 60;
const EMPTY_TTL_S = 2 * 60;
const STALE_MEMBER_MS = 90 * 1000;

const generateRoomCode = () =>
  `DL-${Array.from({ length: 5 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('')}`;
const secretToken = () => crypto.randomBytes(16).toString('base64url');
const hash = (value) => crypto.createHash('sha256').update(String(value)).digest('base64url');
const newMember = () => ({ token: secretToken(), conn: crypto.randomUUID(), seen: Date.now() });

class RoomService {
  constructor(storage) {
    this.storage = storage;
  }

  save(code, room) {
    const empty = !Object.keys(room.members).length;
    return this.storage.set(code, room, empty ? EMPTY_TTL_S : ROOM_TTL_S);
  }

  /** Run `change(room)` under the room's lock and persist the result. */
  update(code, change) {
    return this.storage.lock(code, async () => {
      const room = await this.storage.get(code);
      if (!room) return { error: 'ROOM_NOT_FOUND' };
      this.prune(room);
      const result = await change(room);
      if (!room.destroyed) await this.save(code, room);
      return result;
    });
  }

  prune(room) {
    for (const [userId, member] of Object.entries(room.members)) {
      if (Date.now() - member.seen > STALE_MEMBER_MS) delete room.members[userId];
    }
    if (!room.members[room.owner]) room.owner = Object.keys(room.members)[0] || room.owner;
  }

  async create() {
    let code;
    do code = generateRoomCode();
    while (await this.storage.get(code));
    const userId = crypto.randomUUID();
    const member = newMember();
    await this.save(code, {
      owner: userId,
      locked: false,
      approval: false,
      members: { [userId]: member },
      pending: {},
      invites: {},
    });
    return { roomCode: code, userId, token: member.token, conn: member.conn };
  }
}

const peersOf = (room, userId) => Object.keys(room.members).filter((id) => id !== userId);
const policyOf = (room) => ({ locked: room.locked, approval: room.approval });

// ---- Invitations: high entropy, expiring, optionally single use -------------
const MAX_INVITES = 20;
const MAX_INVITE_TTL_S = 24 * 60 * 60;

Object.assign(RoomService.prototype, {
  createInvite(code, userId, { ttlSeconds, once } = {}) {
    return this.update(code, (room) => {
      if (room.owner !== userId) return { error: 'NOT_OWNER' };
      const ttl = Math.min(MAX_INVITE_TTL_S, Math.max(60, Number(ttlSeconds) || 3600));
      const ticket = secretToken();
      const expiresAt = Date.now() + ttl * 1000;
      for (const [id, invite] of Object.entries(room.invites)) {
        if (invite.expiresAt <= Date.now()) delete room.invites[id];
      }
      const ids = Object.keys(room.invites);
      if (ids.length >= MAX_INVITES) delete room.invites[ids[0]];
      // Only the hash is kept; a leaked store cannot be used to join.
      room.invites[hash(ticket)] = { expiresAt, once: Boolean(once) };
      return { ticket, expiresAt, once: Boolean(once) };
    });
  },
});

module.exports = { RoomService, generateRoomCode };
