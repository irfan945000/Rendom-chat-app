// Central place for every Redis key so the layout is documented in one spot.
module.exports = {
  QUEUE: 'mm:queue', // ZSET  member=userId score=join time (ms)
  PRESENCE_PREFIX: 'presence:', // STRING online|queued|in_chat, with TTL
  CHAT_PTR_PREFIX: 'chat:active:', // STRING userId -> active chatId (no TTL; Postgres is the source of truth)
  presence: (uid) => `presence:${uid}`,
  chatPtr: (uid) => `chat:active:${uid}`,
  denyToken: (jti) => `jwt:deny:${jti}`, // STRING, TTL = remaining token lifetime
  rateLimit: (name, id) => `rl:${name}:${id}`, // STRING counter, TTL = window
};
