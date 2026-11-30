const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const matchmaking = require('../src/services/matchmakingService');
const presence = require('../src/services/presenceService');
const connection = require('../src/services/connectionService');
const chatService = require('../src/services/chatService');
const blockService = require('../src/services/blockService');
const reportService = require('../src/services/reportService');
const notifier = require('../src/services/notifier');
const { schemas } = require('../src/validators/schemas');

beforeEach(h.resetState);

const rejectsWith = (p, code) => assert.rejects(p, (e) => e.code === code);

async function matchedPair() {
  const a = await h.makeOnlineUser('a');
  const b = await h.makeOnlineUser('b');
  await matchmaking.join(a.id);
  const { chatId } = await matchmaking.join(b.id);
  return { a, b, chatId };
}

test('participants can send messages; they are persisted with chat, sender, content, timestamp', async () => {
  const { a, chatId } = await matchedPair();
  const dto = await chatService.sendMessage(a.id, chatId, 'hello');
  assert.equal(dto.mine, true);
  const { rows } = await h.query('SELECT * FROM messages');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].chat_id, chatId);
  assert.equal(rows[0].sender_id, a.id);
  assert.equal(rows[0].content, 'hello');
  assert.ok(rows[0].created_at);
});

test('a non-participant cannot send to or read a chat (and is not told it exists)', async () => {
  const { chatId } = await matchedPair();
  const outsider = await h.makeOnlineUser('o');
  await rejectsWith(chatService.sendMessage(outsider.id, chatId, 'hi'), 'NOT_FOUND');
  await rejectsWith(chatService.listMessages(outsider.id, chatId, { limit: 10 }), 'NOT_FOUND');
  await rejectsWith(chatService.endChat(outsider.id, chatId), 'NOT_FOUND');
  assert.equal((await h.query('SELECT * FROM messages')).rows.length, 0);
});

test('partner receives the message without any sender identity; sender gets an echo', async () => {
  const { a, b, chatId } = await matchedPair();
  const events = [];
  notifier.setIo({ to: (room) => ({ emit: (ev, p) => events.push({ room, ev, p }) }) });
  await chatService.sendMessage(a.id, chatId, 'psst');
  const toB = events.find((e) => e.room === `user:${b.id}`);
  assert.equal(toB.ev, 'chat:message');
  assert.equal(toB.p.mine, false);
  assert.equal(toB.p.content, 'psst');
  const serialized = JSON.stringify(toB.p);
  assert.ok(!serialized.includes(a.id) && !serialized.includes(a.username), 'no sender id/username leaks');
  assert.equal(events.find((e) => e.room === `user:${a.id}`).p.mine, true);
});

test('message validation: empty, whitespace-only, too long, control characters', () => {
  assert.equal(schemas.sendMessage.safeParse({ content: '' }).success, false);
  assert.equal(schemas.sendMessage.safeParse({ content: '   \n ' }).success, false);
  assert.equal(schemas.sendMessage.safeParse({ content: 'x'.repeat(2001) }).success, false);
  assert.equal(schemas.sendMessage.safeParse({ content: 'x'.repeat(2000) }).success, true);
  assert.equal(schemas.sendMessage.safeParse({ content: 123 }).success, false);
  assert.equal(schemas.sendMessage.safeParse({ content: 'a', extra: 1 }).success, false);
  assert.equal(schemas.sendMessage.parse({ content: '  hi\u0000 there\u0007 ' }).content, 'hi there');
});

test('message sending is rate limited per user', async () => {
  const { a, chatId } = await matchedPair();
  for (let i = 0; i < 20; i++) await chatService.sendMessage(a.id, chatId, `m${i}`);
  await assert.rejects(chatService.sendMessage(a.id, chatId, 'one too many'), (e) => e.status === 429 && e.details.retryAfter > 0);
  assert.equal((await h.query('SELECT * FROM messages')).rows.length, 20);
});

test('ending a chat is consistent for both users and idempotent', async () => {
  const { a, b, chatId } = await matchedPair();
  const events = [];
  notifier.setIo({ to: (room) => ({ emit: (ev, p) => events.push({ room, ev, p }) }) });

  const first = await chatService.endChat(a.id, chatId);
  const second = await chatService.endChat(a.id, chatId); // duplicate: no error
  const third = await chatService.endChat(b.id, chatId); // other side ending late: no error
  assert.equal(first.alreadyEnded, false);
  assert.equal(second.alreadyEnded, true);
  assert.equal(third.alreadyEnded, true);

  const ended = events.filter((e) => e.ev === 'chat:ended');
  assert.equal(ended.length, 2, 'exactly one notification per participant');
  assert.equal(ended.find((e) => e.room === `user:${a.id}`).p.endedBy, 'you');
  assert.equal(ended.find((e) => e.room === `user:${b.id}`).p.endedBy, 'partner');

  const { rows } = await h.query('SELECT status, ended_by FROM chat_sessions');
  assert.deepEqual(rows[0], { status: 'ended', ended_by: a.id });
  assert.equal((await h.query('SELECT * FROM chat_participants WHERE is_active = true')).rows.length, 0);
  await rejectsWith(chatService.sendMessage(b.id, chatId, 'too late'), 'CHAT_ENDED');
});

test('concurrent end requests from both users result in a single end', async () => {
  const { a, b, chatId } = await matchedPair();
  const results = await Promise.all([chatService.endChat(a.id, chatId), chatService.endChat(b.id, chatId)]);
  assert.equal(results.filter((r) => !r.alreadyEnded).length, 1);
});

test('skip ends the chat; with requeue the user goes straight back to waiting; duplicate skip is harmless', async () => {
  const { a, b, chatId } = await matchedPair();
  const r1 = await matchmaking.skip(a.id, chatId, true);
  assert.equal(r1.queue.status, 'queued');
  const r2 = await matchmaking.skip(a.id, chatId, true); // duplicate
  assert.equal(r2.alreadyEnded, true);
  assert.equal(r2.queue.status, 'queued');
  assert.equal(await matchmaking.queueLength(), 1);
  assert.equal(await presence.getStatus(b.id), 'online'); // partner not auto-queued
  assert.equal((await h.query('SELECT * FROM chat_sessions')).rows.length, 1);
});

test('history stays readable by participants after the chat ends', async () => {
  const { a, b, chatId } = await matchedPair();
  await chatService.sendMessage(a.id, chatId, 'one');
  await chatService.sendMessage(b.id, chatId, 'two');
  await chatService.endChat(a.id, chatId);
  const msgs = await chatService.listMessages(b.id, chatId, { limit: 10 });
  assert.deepEqual(msgs.map((m) => [m.content, m.mine]), [['one', false], ['two', true]]);
});

test('blocking the partner ends the active chat and prevents future matches', async () => {
  const { a, b, chatId } = await matchedPair();
  await blockService.blockPartner(a.id, chatId);
  assert.equal((await h.query("SELECT * FROM chat_sessions WHERE status = 'active'")).rows.length, 0);
  await blockService.blockPartner(a.id, chatId); // idempotent
  assert.equal((await h.query('SELECT * FROM blocks')).rows.length, 1);

  await matchmaking.join(a.id);
  assert.deepEqual(await matchmaking.join(b.id), { status: 'queued' });
  assert.equal(await matchmaking.queueLength(), 2);
});

test('unblocking allows matching again', async () => {
  const { a, b, chatId } = await matchedPair();
  await blockService.blockPartner(a.id, chatId);
  await blockService.unblockPartner(a.id, chatId);
  await matchmaking.join(a.id);
  assert.equal((await matchmaking.join(b.id)).status, 'matched');
});

test('only a participant can block via a chat', async () => {
  const { chatId } = await matchedPair();
  const outsider = await h.makeOnlineUser('o');
  await rejectsWith(blockService.blockPartner(outsider.id, chatId), 'NOT_FOUND');
});

test('reports require a real shared chat and store reporter, reported, reason and timestamp', async () => {
  const { a, b, chatId } = await matchedPair();
  const stranger = await h.makeOnlineUser('s');
  await rejectsWith(reportService.reportPartner(stranger.id, chatId, { reason: 'spam' }), 'NOT_FOUND');
  await rejectsWith(reportService.reportPartner(a.id, '11111111-1111-4111-8111-111111111111', { reason: 'spam' }), 'NOT_FOUND');

  await reportService.reportPartner(a.id, chatId, { reason: 'harassment', details: 'rude' });
  const { rows } = await h.query('SELECT * FROM reports');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reporter_id, a.id);
  assert.equal(rows[0].reported_id, b.id);
  assert.equal(rows[0].reason, 'harassment');
  assert.ok(rows[0].created_at);
  await rejectsWith(reportService.reportPartner(a.id, chatId, { reason: 'spam' }), 'ALREADY_REPORTED');
});

test('reports remain possible after the chat has ended', async () => {
  const { a, chatId } = await matchedPair();
  await chatService.endChat(a.id, chatId);
  await reportService.reportPartner(a.id, chatId, { reason: 'spam' });
  assert.equal((await h.query('SELECT * FROM reports')).rows.length, 1);
});

test('report validation rejects unknown reasons', () => {
  assert.equal(schemas.report.safeParse({ reason: 'because' }).success, false);
  assert.equal(schemas.report.safeParse({ reason: 'spam', reporterId: 'x' }).success, false);
  assert.equal(schemas.report.safeParse({ reason: 'spam', details: 'x'.repeat(1001) }).success, false);
});

test('disconnect in a chat keeps the chat during the grace period and reconnect resumes the SAME chat', async () => {
  const { a, chatId } = await matchedPair();
  assert.equal((await connection.onDisconnect(a.id)).status, 'in_chat');
  const ttl = await h.redisClient().pttl(`presence:${a.id}`);
  assert.ok(ttl > 0 && ttl <= 30000, 'presence now expires after the grace period');

  const resumed = await connection.onConnect(a.id);
  assert.deepEqual(resumed, { status: 'in_chat', chatId });
  assert.equal((await h.query('SELECT * FROM chat_sessions')).rows.length, 1); // no duplicate session
  await rejectsWith(matchmaking.join(a.id), 'ALREADY_IN_CHAT');
});

test('the reaper ends a chat once a participant stayed disconnected past the grace period', async () => {
  const { a, b, chatId } = await matchedPair();
  await connection.onDisconnect(a.id);
  assert.equal(await chatService.reapStaleChats(), 0); // still within grace
  await h.redisClient().del(`presence:${a.id}`); // grace elapsed -> key expired
  assert.equal(await chatService.reapStaleChats(), 1);
  assert.equal(await chatService.reapStaleChats(), 0); // idempotent
  const { rows } = await h.query('SELECT status, ended_by, end_reason FROM chat_sessions WHERE id = $1', [chatId]);
  assert.deepEqual(rows[0], { status: 'ended', ended_by: null, end_reason: 'disconnected' });
  assert.equal(await presence.getStatus(b.id), 'online'); // partner is free to requeue
});

test('Postgres is the source of truth if Redis loses the active-chat pointer', async () => {
  const { a, chatId } = await matchedPair();
  await h.redisClient().del(`chat:active:${a.id}`);
  assert.equal(await chatService.getActiveChatId(a.id), chatId);
});
