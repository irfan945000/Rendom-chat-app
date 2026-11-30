const { getRedis } = require('../db/redis');
const keys = require('../db/keys');
const config = require('../config');
const logger = require('../logger');
const { E } = require('../utils/AppError');
const rateLimiter = require('./rateLimiter');
const chatService = require('./chatService');
const blockService = require('./blockService');
const notifier = require('./notifier');
const presenceService = require('./presenceService');

/**
 * Atomic "join queue or match" script. Redis runs a script to completion without
 * interleaving other commands, so two simultaneous joins can never both claim the
 * same waiting user, and nobody can be placed in two chats.
 *
 * KEYS[1] = queue (ZSET)
 * ARGV    = userId, nowMs, newChatId, presencePrefix, chatPtrPrefix, presenceTtlMs, ...blockedIds
 *
 * Returns {'OFFLINE'} | {'IN_CHAT'} | {'ALREADY_QUEUED'} | {'QUEUED'} | {'MATCHED', partnerId}
 */
const JOIN_OR_MATCH = `
local uid = ARGV[1]
local presKey = ARGV[4] .. uid

local function setPresence(key, value)
  local t = redis.call('PTTL', key)
  if t < 1 then t = tonumber(ARGV[6]) end
  redis.call('SET', key, value, 'PX', t)
end

local status = redis.call('GET', presKey)
if not status then return {'OFFLINE'} end
if status == 'in_chat' or redis.call('EXISTS', ARGV[5] .. uid) == 1 then return {'IN_CHAT'} end
if status == 'queued' or redis.call('ZSCORE', KEYS[1], uid) then return {'ALREADY_QUEUED'} end

local blocked = {}
for i = 7, #ARGV do blocked[ARGV[i]] = true end

-- Oldest waiters first (FIFO). Bounded scan keeps the script O(1)-ish.
local candidates = redis.call('ZRANGE', KEYS[1], 0, 99)
for _, c in ipairs(candidates) do
  if c ~= uid and not blocked[c] then
    local cStatus = redis.call('GET', ARGV[4] .. c)
    if cStatus == 'queued' and redis.call('EXISTS', ARGV[5] .. c) == 0 then
      -- Eligible, online, queued, not blocked: claim both sides atomically.
      redis.call('ZREM', KEYS[1], c)
      redis.call('SET', ARGV[5] .. uid, ARGV[3])
      redis.call('SET', ARGV[5] .. c, ARGV[3])
      setPresence(presKey, 'in_chat')
      setPresence(ARGV[4] .. c, 'in_chat')
      return {'MATCHED', c}
    elseif cStatus ~= 'queued' then
      redis.call('ZREM', KEYS[1], c) -- stale entry (offline or inconsistent): drop it
    end
  end
end

redis.call('ZADD', KEYS[1], ARGV[2], uid)
setPresence(presKey, 'queued')
return {'QUEUED'}
`;

/**
 * Atomically leave the queue. Only flips queued -> online if the user was really removed,
 * so it cannot clobber a match that happened a moment earlier.
 * KEYS[1]=queue KEYS[2]=presence  ARGV[1]=userId
 */
const LEAVE = `
local removed = redis.call('ZREM', KEYS[1], ARGV[1])
if removed == 1 and redis.call('GET', KEYS[2]) == 'queued' then
  local t = redis.call('PTTL', KEYS[2])
  if t > 0 then redis.call('SET', KEYS[2], 'online', 'PX', t) else redis.call('SET', KEYS[2], 'online') end
end
return removed
`;

async function join(userId) {
  await rateLimiter.enforce('queue', userId, 20, 60);
  const blocked = await blockService.getBlockedIds(userId);
  const chatId = chatService.newChatId();

  const [code, partnerId] = await getRedis().eval(
    JOIN_OR_MATCH, 1, keys.QUEUE,
    userId, Date.now(), chatId, keys.PRESENCE_PREFIX, keys.CHAT_PTR_PREFIX, config.PRESENCE_TTL_SECONDS * 1000,
    ...blocked
  );

  switch (code) {
    case 'OFFLINE':
      throw E.conflict('NOT_ONLINE', 'Open the real-time connection before joining the queue');
    case 'IN_CHAT':
      throw E.conflict('ALREADY_IN_CHAT', 'You are already in an active chat');
    case 'ALREADY_QUEUED':
      throw E.conflict('ALREADY_QUEUED', 'You are already waiting in the queue');
    case 'QUEUED':
      return { status: 'queued' };
    case 'MATCHED':
      return finalizeMatch(chatId, userId, partnerId);
    default:
      throw new Error(`Unexpected matchmaking result: ${code}`);
  }
}

/** Persist the chat created in Redis. If Postgres refuses, roll the Redis half back. */
async function finalizeMatch(chatId, userId, partnerId) {
  try {
    await chatService.createChat(chatId, userId, partnerId);
  } catch (err) {
    logger.error({ err, chatId }, 'failed to persist match; rolling back');
    await chatService.releaseRedis(chatId, userId, partnerId);
    notifier.toUser(partnerId, 'queue:status', { status: 'online', reason: 'match_failed' });
    throw err;
  }
  notifier.toUser(userId, 'matched', { chatId });
  notifier.toUser(partnerId, 'matched', { chatId });
  logger.info({ chatId }, 'users matched');
  return { status: 'matched', chatId };
}

async function leave(userId) {
  const removed = await getRedis().eval(LEAVE, 2, keys.QUEUE, keys.presence(userId), userId);
  return { status: 'online', wasQueued: removed === 1 };
}

/**
 * Skip = end the current chat (idempotent) and optionally go straight back to the queue.
 * A repeated skip never errors: if the user is already queued / re-matched, the current state is returned.
 */
async function skip(userId, chatId, requeue = false) {
  const ended = await chatService.endChat(userId, chatId, 'skipped');
  if (!requeue) return { chatId: ended.chatId, alreadyEnded: ended.alreadyEnded };
  try {
    return { chatId: ended.chatId, alreadyEnded: ended.alreadyEnded, queue: await join(userId) };
  } catch (err) {
    if (err.code === 'ALREADY_QUEUED' || err.code === 'ALREADY_IN_CHAT') {
      return { chatId: ended.chatId, alreadyEnded: ended.alreadyEnded, queue: await status(userId) };
    }
    throw err;
  }
}

async function status(userId) {
  const presence = await presenceService.getStatus(userId);
  const chatId = presence === 'in_chat' ? await chatService.getActiveChatId(userId) : null;
  return { status: presence, ...(chatId ? { chatId } : {}) };
}

/** Number of users currently waiting (diagnostics). */
async function queueLength() {
  return getRedis().zcard(keys.QUEUE);
}

module.exports = { join, leave, skip, status, queueLength };
