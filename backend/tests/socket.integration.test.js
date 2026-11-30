const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const chatService = require('../src/services/chatService');

let server;
beforeEach(async () => {
  await h.resetState();
  server = await h.startServer();
});
afterEach(() => server.close());

/** Two users, connected and matched. Returns sockets and the shared chatId. */
async function matchedPair() {
  const a = await h.makeUser('a');
  const b = await h.makeUser('b');
  const sa = (await h.connect(server, a.token)).socket;
  const sb = (await h.connect(server, b.token)).socket;
  const ma = h.waitFor(sa, 'matched');
  const mb = h.waitFor(sb, 'matched');
  assert.equal((await h.emit(sa, 'queue:join')).data.status, 'queued');
  const res = await h.emit(sb, 'queue:join');
  assert.equal(res.data.status, 'matched');
  const [pa, pb] = await Promise.all([ma, mb]);
  assert.equal(pa.chatId, pb.chatId);
  return { a, b, sa, sb, chatId: pa.chatId };
}

test('socket connection requires a valid token', async () => {
  await assert.rejects(h.connect(server, 'bogus'), /Invalid or expired token/);
  await assert.rejects(h.connect(server, undefined), /Authentication required/);
});

test('connecting marks the user online; heartbeat refreshes presence', async () => {
  const u = await h.makeUser('u');
  const { socket, info } = await h.connect(server, u.token);
  assert.equal(info.status, 'online');
  assert.equal((await h.emit(socket, 'presence:heartbeat')).data.status, 'online');
  assert.ok((await h.redisClient().pttl(`presence:${u.id}`)) > 0, 'presence has a TTL');
});

test('both users are notified of a match and can exchange messages in real time', async () => {
  const { sa, sb, chatId } = await matchedPair();
  const got = h.waitFor(sb, 'chat:message');
  const echo = h.waitFor(sa, 'chat:message');
  const ack = await h.emit(sa, 'chat:message', { chatId, content: '  hello  ' });
  assert.equal(ack.success, true);
  const m = await got;
  assert.equal(m.content, 'hello');
  assert.equal(m.mine, false);
  assert.equal((await echo).mine, true);
  assert.equal((await h.query('SELECT * FROM messages')).rows.length, 1);
});

test('duplicate queue:join over sockets is rejected', async () => {
  const u = await h.makeUser('u');
  const { socket } = await h.connect(server, u.token);
  assert.equal((await h.emit(socket, 'queue:join')).data.status, 'queued');
  const dup = await h.emit(socket, 'queue:join');
  assert.equal(dup.success, false);
  assert.equal(dup.error.code, 'ALREADY_QUEUED');
});

test('joining while in an active chat is rejected', async () => {
  const { sa } = await matchedPair();
  const r = await h.emit(sa, 'queue:join');
  assert.equal(r.error.code, 'ALREADY_IN_CHAT');
});

test('blocked users are not matched by the socket flow', async () => {
  const a = await h.makeUser('a');
  const b = await h.makeUser('b');
  await h.query('INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2)', [a.id, b.id]);
  const sa = (await h.connect(server, a.token)).socket;
  const sb = (await h.connect(server, b.token)).socket;
  await h.emit(sa, 'queue:join');
  const r = await h.emit(sb, 'queue:join');
  assert.equal(r.data.status, 'queued');
  await h.expectNo(sa, 'matched');
  assert.equal((await h.query('SELECT * FROM chat_sessions')).rows.length, 0);
});

test('unauthorized chat access over sockets: outsider cannot send, end, or receive messages', async () => {
  const { sa, sb, chatId } = await matchedPair();
  const o = await h.makeUser('o');
  const so = (await h.connect(server, o.token)).socket;
  const noMsg = h.expectNo(so, 'chat:message');
  assert.equal((await h.emit(so, 'chat:message', { chatId, content: 'intrude' })).error.code, 'NOT_FOUND');
  assert.equal((await h.emit(so, 'chat:end', { chatId })).error.code, 'NOT_FOUND');
  assert.equal((await h.emit(so, 'chat:skip', { chatId })).error.code, 'NOT_FOUND');
  await h.emit(sa, 'chat:message', { chatId, content: 'private' });
  await noMsg;
  assert.equal((await h.query('SELECT * FROM messages')).rows.length, 1);
  assert.equal((await h.query("SELECT * FROM chat_sessions WHERE status = 'active'")).rows.length, 1);
  void sb;
});

test('client-supplied user ids are rejected, so a user cannot act as someone else', async () => {
  const { a, sa, chatId } = await matchedPair();
  const other = await h.makeUser('x');
  const r = await h.emit(sa, 'chat:message', { chatId, content: 'hi', userId: other.id, senderId: other.id });
  assert.equal(r.error.code, 'VALIDATION_ERROR');
  const ok = await h.emit(sa, 'chat:message', { chatId, content: 'hi' });
  assert.equal(ok.success, true);
  assert.equal((await h.query('SELECT sender_id FROM messages')).rows[0].sender_id, a.id);
});

test('socket payload validation: bad chat id, empty and oversized content', async () => {
  const { sa, chatId } = await matchedPair();
  assert.equal((await h.emit(sa, 'chat:message', { chatId: 'nope', content: 'x' })).error.code, 'VALIDATION_ERROR');
  assert.equal((await h.emit(sa, 'chat:message', { chatId, content: '   ' })).error.code, 'VALIDATION_ERROR');
  assert.equal((await h.emit(sa, 'chat:message', { chatId, content: 'x'.repeat(2001) })).error.code, 'VALIDATION_ERROR');
  assert.equal((await h.emit(sa, 'chat:message', null)).error.code, 'VALIDATION_ERROR');
});

test('message flooding over a socket is rate limited', async () => {
  const { sa, chatId } = await matchedPair();
  let limited;
  for (let i = 0; i < 25 && !limited; i++) {
    const r = await h.emit(sa, 'chat:message', { chatId, content: `m${i}` });
    if (!r.success) limited = r;
  }
  assert.equal(limited.error.code, 'RATE_LIMITED');
});

test('skip ends the session for BOTH users exactly once; duplicates are harmless', async () => {
  const { sa, sb, chatId } = await matchedPair();
  const endedA = h.waitFor(sa, 'chat:ended');
  const endedB = h.waitFor(sb, 'chat:ended');
  const r1 = await h.emit(sa, 'chat:skip', { chatId });
  assert.equal(r1.success, true);
  assert.deepEqual(await endedA, { chatId, reason: 'skipped', endedBy: 'you' });
  assert.deepEqual(await endedB, { chatId, reason: 'skipped', endedBy: 'partner' });

  const noDup = h.expectNo(sb, 'chat:ended');
  const r2 = await h.emit(sa, 'chat:skip', { chatId });
  const r3 = await h.emit(sb, 'chat:end', { chatId });
  assert.equal(r2.success && r3.success, true);
  assert.equal(r2.data.alreadyEnded, true);
  await noDup;
  const rejected = await h.emit(sb, 'chat:message', { chatId, content: 'late' });
  assert.equal(rejected.error.code, 'CHAT_ENDED');
});

test('after skipping, users can requeue and get matched with new partners', async () => {
  const { a, sa, sb, chatId } = await matchedPair();
  const c = await h.makeUser('c');
  const sc = (await h.connect(server, c.token)).socket;
  await h.emit(sc, 'queue:join');

  const r = await h.emit(sa, 'chat:skip', { chatId, requeue: true });
  assert.equal(r.data.queue.status, 'matched'); // c was waiting
  assert.notEqual(r.data.queue.chatId, chatId);
  assert.equal((await h.emit(sb, 'queue:join')).data.status, 'queued'); // b may also rejoin
  // (filtered in JS: pg-mem wrongly answers `WHERE user_id = $1` from the partial unique index)
  const rows = (await h.query('SELECT * FROM chat_participants')).rows.filter((p) => p.user_id === a.id);
  assert.equal(rows.length, 2);
  assert.equal(rows.filter((p) => p.is_active).length, 1);
});

test('queued user who disconnects is removed from the queue and cannot be matched', async () => {
  const a = await h.makeUser('a');
  const b = await h.makeUser('b');
  const sa = (await h.connect(server, a.token)).socket;
  await h.emit(sa, 'queue:join');
  assert.equal(await h.redisClient().zcard('mm:queue'), 1);
  sa.close();
  await h.sleep(150);
  assert.equal(await h.redisClient().zcard('mm:queue'), 0);
  assert.equal(await h.redisClient().get(`presence:${a.id}`), null);

  const sb = (await h.connect(server, b.token)).socket;
  assert.equal((await h.emit(sb, 'queue:join')).data.status, 'queued');
});

test('disconnect mid-chat: partner is told, reconnect resumes the same chat with no new session', async () => {
  const { a, sa, sb, chatId } = await matchedPair();
  const gone = h.waitFor(sb, 'partner:disconnected');
  sa.close();
  assert.equal((await gone).chatId, chatId);
  assert.equal((await h.query("SELECT * FROM chat_sessions WHERE status = 'active'")).rows.length, 1);

  const back = h.waitFor(sb, 'partner:reconnected');
  const { socket: sa2, info } = await h.connect(server, a.token);
  assert.deepEqual(info, { status: 'in_chat', chatId });
  assert.equal((await back).chatId, chatId);

  const got = h.waitFor(sb, 'chat:message');
  assert.equal((await h.emit(sa2, 'chat:message', { chatId, content: 'i am back' })).success, true);
  assert.equal((await got).content, 'i am back');
  assert.equal((await h.query('SELECT * FROM chat_sessions')).rows.length, 1);
  assert.equal((await h.emit(sa2, 'queue:join')).error.code, 'ALREADY_IN_CHAT');
});

test('a second tab does not trigger disconnect handling when the first one closes', async () => {
  const { a, sa, sb, chatId } = await matchedPair();
  const { socket: tab2 } = await h.connect(server, a.token);
  const noGone = h.expectNo(sb, 'partner:disconnected', 400);
  sa.close();
  await noGone;
  assert.equal((await h.emit(tab2, 'chat:message', { chatId, content: 'still here' })).success, true);
});

test('a participant who never returns has the chat ended for the partner by the reaper', async () => {
  const { a, sa, sb, chatId } = await matchedPair();
  const ended = h.waitFor(sb, 'chat:ended');
  sa.close();
  await h.sleep(150);
  assert.equal(await chatService.reapStaleChats(), 0); // still inside the grace period
  await h.redisClient().del(`presence:${a.id}`); // grace period elapsed -> presence key expired
  assert.equal(await chatService.reapStaleChats(), 1);
  assert.deepEqual(await ended, { chatId, reason: 'disconnected', endedBy: 'system' });
});

test('logout ends the active chat for the partner and drops the user\'s sockets', async () => {
  const request = require('supertest');
  const { a, sa, sb, chatId } = await matchedPair();
  const ended = h.waitFor(sb, 'chat:ended');
  const dropped = new Promise((r) => sa.once('disconnect', r));
  const res = await request(server.app).post('/api/auth/logout').set('Authorization', `Bearer ${a.token}`);
  assert.equal(res.status, 200);
  assert.equal((await ended).reason, 'logout');
  await dropped;
  await assert.rejects(h.connect(server, a.token), /revoked/);
});
