const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const matchmaking = require('../src/services/matchmakingService');
const presence = require('../src/services/presenceService');
const connection = require('../src/services/connectionService');
const blockService = require('../src/services/blockService');
const chatService = require('../src/services/chatService');

beforeEach(h.resetState);

const rejectsWith = (p, code) => assert.rejects(p, (e) => e.code === code);

test('a lone user is queued and kept waiting', async () => {
  const a = await h.makeOnlineUser('a');
  assert.deepEqual(await matchmaking.join(a.id), { status: 'queued' });
  assert.equal(await presence.getStatus(a.id), 'queued');
  assert.equal(await matchmaking.queueLength(), 1);
});

test('two online users are matched into one persisted chat', async () => {
  const a = await h.makeOnlineUser('a');
  const b = await h.makeOnlineUser('b');
  await matchmaking.join(a.id);
  const res = await matchmaking.join(b.id);
  assert.equal(res.status, 'matched');
  assert.equal(await matchmaking.queueLength(), 0);
  assert.equal(await presence.getStatus(a.id), 'in_chat');
  assert.equal(await presence.getStatus(b.id), 'in_chat');
  const { rows } = await h.query('SELECT * FROM chat_sessions');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, res.chatId);
  assert.notEqual(rows[0].user_a, rows[0].user_b);
});

test('duplicate queue requests are rejected and do not duplicate the entry', async () => {
  const a = await h.makeOnlineUser('a');
  await matchmaking.join(a.id);
  await rejectsWith(matchmaking.join(a.id), 'ALREADY_QUEUED');
  assert.equal(await matchmaking.queueLength(), 1);
});

test('a user can never be matched with themselves', async () => {
  const a = await h.makeOnlineUser('a');
  await matchmaking.join(a.id);
  await rejectsWith(matchmaking.join(a.id), 'ALREADY_QUEUED');
  const { rows } = await h.query('SELECT * FROM chat_sessions');
  assert.equal(rows.length, 0);
});

test('a user in an active chat cannot join the queue', async () => {
  const a = await h.makeOnlineUser('a');
  const b = await h.makeOnlineUser('b');
  await matchmaking.join(a.id);
  await matchmaking.join(b.id);
  await rejectsWith(matchmaking.join(a.id), 'ALREADY_IN_CHAT');
});

test('offline users cannot join', async () => {
  const a = await h.makeUser('a'); // never touched presence
  await rejectsWith(matchmaking.join(a.id), 'NOT_ONLINE');
});

test('users who blocked each other are never matched (either direction)', async () => {
  const a = await h.makeOnlineUser('a');
  const b = await h.makeOnlineUser('b');
  const c = await h.makeOnlineUser('c');
  await h.query('INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2)', [a.id, b.id]);

  await matchmaking.join(a.id);
  assert.deepEqual(await matchmaking.join(b.id), { status: 'queued' }); // b skips blocked a

  const res = await matchmaking.join(c.id); // c is eligible with the oldest compatible waiter (a)
  assert.equal(res.status, 'matched');
  const { rows } = await h.query('SELECT user_a, user_b FROM chat_sessions WHERE id = $1', [res.chatId]);
  const pair = [rows[0].user_a, rows[0].user_b].sort();
  assert.deepEqual(pair, [a.id, c.id].sort());
  assert.equal(await presence.getStatus(b.id), 'queued'); // b still waiting
});

test('blocks are honoured when the blocked user is the one who joins second', async () => {
  const a = await h.makeOnlineUser('a');
  const b = await h.makeOnlineUser('b');
  await h.query('INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2)', [b.id, a.id]);
  await matchmaking.join(a.id);
  assert.deepEqual(await matchmaking.join(b.id), { status: 'queued' });
  assert.equal(await matchmaking.queueLength(), 2);
});

test('a block created after the snapshot is still caught when the chat is persisted', async () => {
  const a = await h.makeOnlineUser('a');
  const b = await h.makeOnlineUser('b');
  await matchmaking.join(a.id);
  // Block lands between the Redis match and the Postgres insert.
  const orig = blockService.getBlockedIds;
  blockService.getBlockedIds = async (id) => {
    const r = await orig(id);
    await h.query('INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2)', [a.id, b.id]);
    return r;
  };
  try {
    await rejectsWith(matchmaking.join(b.id), 'BLOCKED');
  } finally {
    blockService.getBlockedIds = orig;
  }
  assert.equal((await h.query('SELECT * FROM chat_sessions')).rows.length, 0);
  assert.equal(await presence.getStatus(a.id), 'online'); // redis rolled back, nobody stuck in_chat
  assert.equal(await presence.getStatus(b.id), 'online');
});

test('simultaneous joins never put a user in more than one chat', async () => {
  const users = await Promise.all(Array.from({ length: 20 }, (_, i) => h.makeOnlineUser(`u${i}`)));
  const results = await Promise.allSettled(users.map((u) => matchmaking.join(u.id)));
  assert.ok(results.every((r) => r.status === 'fulfilled'));

  const { rows } = await h.query('SELECT user_id, count(*) AS n FROM chat_participants GROUP BY user_id');
  assert.equal(rows.length, 20);
  assert.ok(rows.every((r) => Number(r.n) === 1), 'each user in exactly one chat');
  assert.equal((await h.query('SELECT * FROM chat_sessions')).rows.length, 10);
  assert.equal(await matchmaking.queueLength(), 0);
});

test('simultaneous joins with an odd count leave exactly one waiting user', async () => {
  const users = await Promise.all(Array.from({ length: 7 }, (_, i) => h.makeOnlineUser(`u${i}`)));
  await Promise.all(users.map((u) => matchmaking.join(u.id)));
  assert.equal((await h.query('SELECT * FROM chat_sessions')).rows.length, 3);
  assert.equal(await matchmaking.queueLength(), 1);
});

test('two simultaneous joiners racing for a single waiter produce exactly one chat', async () => {
  const waiter = await h.makeOnlineUser('w');
  const x = await h.makeOnlineUser('x');
  const y = await h.makeOnlineUser('y');
  await matchmaking.join(waiter.id);
  await Promise.all([matchmaking.join(x.id), matchmaking.join(y.id)]);
  const { rows } = await h.query('SELECT user_id, count(*) AS n FROM chat_participants GROUP BY user_id');
  assert.ok(rows.every((r) => Number(r.n) === 1));
  assert.equal((await h.query('SELECT * FROM chat_sessions')).rows.length, 1);
  assert.equal(await matchmaking.queueLength(), 1);
});

test('leaving the queue removes the user and returns them to online', async () => {
  const a = await h.makeOnlineUser('a');
  await matchmaking.join(a.id);
  assert.deepEqual(await matchmaking.leave(a.id), { status: 'online', wasQueued: true });
  assert.equal(await matchmaking.queueLength(), 0);
  assert.equal(await presence.getStatus(a.id), 'online');
  assert.deepEqual(await matchmaking.leave(a.id), { status: 'online', wasQueued: false }); // idempotent
  await matchmaking.join(a.id); // can rejoin
});

test('leaving cannot undo a match that already happened', async () => {
  const a = await h.makeOnlineUser('a');
  const b = await h.makeOnlineUser('b');
  await matchmaking.join(a.id);
  await matchmaking.join(b.id);
  assert.equal((await matchmaking.leave(a.id)).wasQueued, false);
  assert.equal(await presence.getStatus(a.id), 'in_chat');
});

test('a disconnected queued user is removed from the queue and never matched', async () => {
  const a = await h.makeOnlineUser('a');
  const b = await h.makeOnlineUser('b');
  await matchmaking.join(a.id);
  await connection.onDisconnect(a.id);
  assert.equal(await matchmaking.queueLength(), 0);
  assert.equal(await presence.getStatus(a.id), 'offline');
  assert.deepEqual(await matchmaking.join(b.id), { status: 'queued' });
});

test('a queue entry whose presence expired is dropped instead of matched', async () => {
  const a = await h.makeOnlineUser('a');
  const b = await h.makeOnlineUser('b');
  await matchmaking.join(a.id);
  await h.redisClient().del(`presence:${a.id}`); // heartbeat timed out
  assert.deepEqual(await matchmaking.join(b.id), { status: 'queued' });
  assert.equal(await matchmaking.queueLength(), 1); // only b
});

test('after a chat ends both users may rejoin the queue', async () => {
  const a = await h.makeOnlineUser('a');
  const b = await h.makeOnlineUser('b');
  await matchmaking.join(a.id);
  const { chatId } = await matchmaking.join(b.id);
  await chatService.endChat(a.id, chatId);
  assert.equal(await presence.getStatus(a.id), 'online');
  assert.equal(await presence.getStatus(b.id), 'online');
  assert.deepEqual(await matchmaking.join(a.id), { status: 'queued' });
  assert.equal((await matchmaking.join(b.id)).status, 'matched');
});

test('the database itself refuses a second active chat for one user', async () => {
  const a = await h.makeUser('a');
  const b = await h.makeUser('b');
  const c = await h.makeUser('c');
  await chatService.createChat(chatService.newChatId(), a.id, b.id);
  await rejectsWith(chatService.createChat(chatService.newChatId(), a.id, c.id), 'ALREADY_IN_CHAT');
  // NOTE: pg-mem does not implement ROLLBACK, so we can't assert the half-inserted session
  // row disappears here; on real PostgreSQL the surrounding transaction removes it.
});
