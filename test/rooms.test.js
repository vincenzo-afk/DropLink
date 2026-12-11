const { test } = require('node:test');
const assert = require('node:assert');
const RedisMock = require('ioredis-mock');
const { memoryStorage, redisStorage } = require('../server/storage');
const { RoomService } = require('../server/rooms');

const backends = { memory: () => memoryStorage(), redis: () => redisStorage(new RedisMock()) };

for (const [name, make] of Object.entries(backends)) {
  const setup = async () => {
    const rooms = new RoomService(make());
    const owner = await rooms.create();
    const invite = async (options) => (await rooms.createInvite(owner.roomCode, owner.userId, options)).ticket;
    return { rooms, owner, code: owner.roomCode, invite };
  };

  test(`${name}: joining needs a valid ticket, not just the code`, async () => {
    const { rooms, code, invite } = await setup();
    assert.strictEqual((await rooms.join(code, 'guess')).error, 'INVITE_INVALID');
    assert.deepStrictEqual((await rooms.join(code, await invite())).peers.length, 1);
  });

  test(`${name}: one-time invitations work once, even when raced`, async () => {
    const { rooms, code, invite } = await setup();
    const ticket = await invite({ once: true });
    const results = await Promise.all([rooms.join(code, ticket), rooms.join(code, ticket)]);
    assert.strictEqual(results.filter((r) => r.userId).length, 1);
  });

  test(`${name}: invitations expire`, async (t) => {
    const { rooms, owner, code, invite } = await setup();
    const ticket = await invite({ ttlSeconds: 60 });
    const later = Date.now() + 61000;
    t.mock.method(Date, 'now', () => later);
    await rooms.update(code, (room) => { room.members[owner.userId].seen = later; });
    assert.strictEqual((await rooms.join(code, ticket)).error, 'INVITE_INVALID');
  });

  test(`${name}: lock, approval and owner-only controls`, async () => {
    const { rooms, owner, code, invite } = await setup();
    const ticket = await invite();
    await rooms.setPolicy(code, owner.userId, { locked: true });
    assert.strictEqual((await rooms.join(code, ticket)).error, 'ROOM_LOCKED');
    await rooms.setPolicy(code, owner.userId, { locked: false, approval: true });
    const guest = await rooms.join(code, ticket, 'sealed');
    assert.strictEqual(guest.pending, true);
    assert.strictEqual(guest.peers, undefined);
    for (const call of [
      rooms.decide(code, guest.userId, guest.userId, true),
      rooms.setPolicy(code, guest.userId, { approval: false }),
      rooms.createInvite(code, guest.userId),
      rooms.destroy(code, guest.userId),
    ]) assert.strictEqual((await call).error, 'NOT_OWNER');
    assert.strictEqual((await rooms.decide(code, owner.userId, guest.userId, true)).approved, true);
  });

  test(`${name}: destroying a room invalidates tickets and sessions`, async () => {
    const { rooms, owner, code, invite } = await setup();
    const ticket = await invite();
    await rooms.destroy(code, owner.userId);
    assert.strictEqual((await rooms.join(code, ticket)).error, 'ROOM_NOT_FOUND');
    assert.strictEqual((await rooms.resume(code, owner.userId, owner.token)).error, 'ROOM_NOT_FOUND');
  });

  test(`${name}: ownership passes on when the owner leaves`, async () => {
    const { rooms, owner, code, invite } = await setup();
    const guest = await rooms.join(code, await invite());
    const result = await rooms.leave(code, owner.userId);
    assert.deepStrictEqual([result.ownerChanged, result.owner], [true, guest.userId]);
  });
}
