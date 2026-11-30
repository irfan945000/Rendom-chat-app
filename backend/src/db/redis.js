const Redis = require('ioredis');
const config = require('../config');

let client = null;

function getRedis() {
  if (!client) client = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
  return client;
}

/** Replace the client (used by tests to inject ioredis-mock). */
function setRedis(c) {
  client = c;
}

async function close() {
  if (client) await client.quit().catch(() => {});
  client = null;
}

module.exports = { getRedis, setRedis, close };
