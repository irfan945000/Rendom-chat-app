const { getRedis } = require('../db/redis');
const keys = require('../db/keys');
const { E } = require('../utils/AppError');

// Atomic fixed-window counter: INCR and set the expiry on first hit (or if it was lost).
const SCRIPT = `
local n = redis.call('INCR', KEYS[1])
local ttl = redis.call('TTL', KEYS[1])
if n == 1 or ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {n, ttl}
`;

/** @returns {{allowed:boolean, remaining:number, retryAfter:number}} */
async function consume(name, id, max, windowSeconds) {
  const [count, ttl] = await getRedis().eval(SCRIPT, 1, keys.rateLimit(name, id), windowSeconds);
  return { allowed: count <= max, remaining: Math.max(0, max - count), retryAfter: Math.max(1, Number(ttl)) };
}

/** Throws a 429 AppError when the limit is exceeded. */
async function enforce(name, id, max, windowSeconds) {
  const r = await consume(name, id, max, windowSeconds);
  if (!r.allowed) throw E.tooMany(r.retryAfter);
  return r;
}

module.exports = { consume, enforce };
