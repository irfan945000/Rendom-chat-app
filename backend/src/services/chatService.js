const { randomUUID } = require('crypto');
const { query, withTransaction } = require('../db/pool');
const { getRedis } = require('../db/redis');
const keys = require('../db/keys');
const config = require('../config');
const logger = require('../logger');
const { E } = require('../utils/AppError');
const rateLimiter = require('./rateLimiter');
const notifier = require('./notifier');

// Clear both users' active-chat pointers (only if they still point at THIS chat) and
// move their presence in_chat -> online, preserving the TTL.
// KEYS: ptrA presA ptrB presB   ARGV: chatId, defaultTtlMs
const RELEASE = `
for i = 1, 3, 2 do
  if redis.call('GET', KEYS[i]) == ARGV[1] then
    redis.call('DEL', KEYS[i])
    if redis.call('GET', KEYS[i + 1]) == 'in_chat' then
      local t = redis.call('PTTL', KEYS[i + 1])
      if t < 1 then t = tonumber(ARGV[2]) end
      redis.call('SET', KEYS[i + 1], 'online', 'PX', t)
    end
  end
end
return 1
`;

const partnerOf = (chat, userId) => (chat.user_a === userId ? chat.user_b : chat.user_a);

/**
 * Creates the session + participant rows atomically. Throws if a user is already in an
 * active chat (partial unique index) or the pair is blocked.
 */
async function createChat(chatId, userA, userB) {
  try {
    await withTransaction(async (c) => {
      // Closes the race between a concurrent block and the matchmaking snapshot of blocks.
      const blocked = await c.query(
        'SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)',
        [userA, userB]
      );
      if (blocked.rows.length > 0) throw E.conflict('BLOCKED', 'These users cannot be matched');
      await c.query('INSERT INTO chat_sessions (id, user_a, user_b) VALUES ($1, $2, $3)', [chatId, userA, userB]);
      await c.query('INSERT INTO chat_participants (chat_id, user_id) VALUES ($1, $2)', [chatId, userA]);
      await c.query('INSERT INTO chat_participants (chat_id, user_id) VALUES ($1, $2)', [chatId, userB]);
    });
  } catch (err) {
    if (err.code === '23505') throw E.conflict('ALREADY_IN_CHAT', 'A user is already in an active chat');
    throw err;
  }
}

/** Clear the Redis half of a chat (pointers + presence) for both users. */
async function releaseRedis(chatId, userA, userB) {
  await getRedis().eval(
    RELEASE, 4, keys.chatPtr(userA), keys.presence(userA), keys.chatPtr(userB), keys.presence(userB),
    chatId, config.PRESENCE_TTL_SECONDS * 1000
  );
}

/** Returns the session row if `userId` is a participant; otherwise 404 (never confirms the chat exists). */
async function getChatForParticipant(chatId, userId) {
  const { rows } = await query('SELECT * FROM chat_sessions WHERE id = $1 AND (user_a = $2 OR user_b = $2)', [chatId, userId]);
  if (!rows[0]) throw E.notFound('Chat not found');
  return rows[0];
}

/** Active chat id for a user. Redis first; Postgres is the source of truth if Redis lost the pointer. */
async function getActiveChatId(userId) {
  const redis = getRedis();
  const cached = await redis.get(keys.chatPtr(userId));
  if (cached) return cached;
  const { rows } = await query('SELECT chat_id FROM chat_participants WHERE user_id = $1 AND is_active = true', [userId]);
  if (!rows[0]) return null;
  await redis.set(keys.chatPtr(userId), rows[0].chat_id);
  return rows[0].chat_id;
}

async function getCurrentChat(userId) {
  const chatId = await getActiveChatId(userId);
  if (!chatId) return null;
  const chat = await getChatForParticipant(chatId, userId);
  return { chatId: chat.id, status: chat.status, createdAt: chat.created_at };
}

const toMessageDto = (row, userId) => ({
  id: String(row.id),
  chatId: row.chat_id,
  mine: row.sender_id === userId, // sender identity is never exposed, only "me vs partner"
  content: row.content,
  createdAt: row.created_at,
});

async function sendMessage(userId, chatId, content) {
  await rateLimiter.enforce('msg', userId, config.MESSAGE_RATE_LIMIT_MAX, config.MESSAGE_RATE_LIMIT_WINDOW_SECONDS);
  const chat = await getChatForParticipant(chatId, userId);
  if (chat.status !== 'active') throw E.conflict('CHAT_ENDED', 'This chat has ended');

  // Conditional insert: closes the race with a concurrent end/skip.
  const { rows } = await query(
    `INSERT INTO messages (chat_id, sender_id, content)
     SELECT $1, $2, $3 WHERE EXISTS (SELECT 1 FROM chat_sessions WHERE id = $1 AND status = 'active')
     RETURNING id, chat_id, sender_id, content, created_at`,
    [chatId, userId, content]
  );
  if (!rows[0]) throw E.conflict('CHAT_ENDED', 'This chat has ended');

  const partnerId = partnerOf(chat, userId);
  notifier.toUser(userId, 'chat:message', toMessageDto(rows[0], userId)); // echo to sender's other tabs
  notifier.toUser(partnerId, 'chat:message', toMessageDto(rows[0], partnerId));
  return toMessageDto(rows[0], userId);
}

async function listMessages(userId, chatId, { before, limit }) {
  await getChatForParticipant(chatId, userId);
  const params = [chatId, limit];
  let where = 'chat_id = $1';
  if (before) {
    params.push(before);
    where += ' AND id < $3';
  }
  const { rows } = await query(`SELECT * FROM messages WHERE ${where} ORDER BY id DESC LIMIT $2`, params);
  return rows.reverse().map((r) => toMessageDto(r, userId));
}

/**
 * End a chat row. Idempotent: the UPDATE only matches while status='active', so a duplicate
 * end/skip returns alreadyEnded=true and sends no duplicate notifications. actorId null = system.
 */
async function endChatRow(chat, actorId, reason) {
  const { rows } = await query(
    `UPDATE chat_sessions SET status = 'ended', ended_by = $2, end_reason = $3, ended_at = now()
     WHERE id = $1 AND status = 'active' RETURNING id`,
    [chat.id, actorId, reason]
  );
  if (!rows[0]) return { chatId: chat.id, alreadyEnded: true };
  await query('UPDATE chat_participants SET is_active = false WHERE chat_id = $1', [chat.id]);
  await releaseRedis(chat.id, chat.user_a, chat.user_b);

  for (const uid of [chat.user_a, chat.user_b]) {
    notifier.toUser(uid, 'chat:ended', {
      chatId: chat.id,
      reason,
      endedBy: actorId === null ? 'system' : actorId === uid ? 'you' : 'partner',
    });
  }
  logger.info({ chatId: chat.id, reason }, 'chat ended');
  return { chatId: chat.id, alreadyEnded: false };
}

async function endChat(userId, chatId, reason = 'ended') {
  const chat = await getChatForParticipant(chatId, userId);
  return endChatRow(chat, userId, reason);
}

async function endActiveChatForUser(userId, reason) {
  const chatId = await getActiveChatId(userId);
  if (!chatId) return null;
  return endChat(userId, chatId, reason);
}

/** Ends active chats where a participant's presence has expired (disconnect grace elapsed). */
async function reapStaleChats() {
  const { rows } = await query("SELECT * FROM chat_sessions WHERE status = 'active'");
  const redis = getRedis();
  let ended = 0;
  for (const chat of rows) {
    const [a, b] = await Promise.all([redis.exists(keys.presence(chat.user_a)), redis.exists(keys.presence(chat.user_b))]);
    if (a === 0 || b === 0) {
      const r = await endChatRow(chat, null, 'disconnected');
      if (!r.alreadyEnded) ended++;
    }
  }
  return ended;
}

module.exports = {
  createChat, releaseRedis, getChatForParticipant, getActiveChatId, getCurrentChat,
  sendMessage, listMessages, endChat, endActiveChatForUser, reapStaleChats, partnerOf,
  newChatId: randomUUID,
};
