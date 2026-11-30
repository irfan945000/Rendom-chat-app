const { getRedis } = require('../db/redis');
const keys = require('../db/keys');
const config = require('../config');

const STATUS = { ONLINE: 'online', QUEUED: 'queued', IN_CHAT: 'in_chat', OFFLINE: 'offline' };

// KEYS[1]=presence KEYS[2]=chat pointer  ARGV[1]=ttl ms
// Used for both "socket connected" and heartbeats. Never downgrades in_chat/queued state.
const TOUCH = `
local ttl = tonumber(ARGV[1])
if redis.call('GET', KEYS[2]) then
  redis.call('SET', KEYS[1], 'in_chat', 'PX', ttl)
  return 'in_chat'
end
local s = redis.call('GET', KEYS[1])
if s then
  redis.call('PEXPIRE', KEYS[1], ttl)
  return s
end
redis.call('SET', KEYS[1], 'online', 'PX', ttl)
return 'online'
`;

// KEYS[1]=queue KEYS[2]=presence  ARGV[1]=userId ARGV[2]=grace ms
// Leave the queue and either start the reconnect grace period (in a chat) or go offline.
const DISCONNECT = `
redis.call('ZREM', KEYS[1], ARGV[1])
local s = redis.call('GET', KEYS[2])
if s == 'in_chat' then
  redis.call('PEXPIRE', KEYS[2], ARGV[2])
  return 'in_chat'
end
redis.call('DEL', KEYS[2])
return 'offline'
`;

/** Mark the user online (or refresh). Returns the resulting status. */
async function touch(userId) {
  return getRedis().eval(TOUCH, 2, keys.presence(userId), keys.chatPtr(userId), config.PRESENCE_TTL_SECONDS * 1000);
}

/** Called when a user's last socket disconnects. */
async function markDisconnected(userId) {
  return getRedis().eval(
    DISCONNECT, 2, keys.QUEUE, keys.presence(userId), userId, config.DISCONNECT_GRACE_SECONDS * 1000
  );
}

async function getStatus(userId) {
  return (await getRedis().get(keys.presence(userId))) || STATUS.OFFLINE;
}

async function isOnline(userId) {
  return (await getRedis().exists(keys.presence(userId))) === 1;
}

module.exports = { STATUS, touch, markDisconnected, getStatus, isOnline };
