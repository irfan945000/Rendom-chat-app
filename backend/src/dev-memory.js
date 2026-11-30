/**
 * Development-only entrypoint: runs the full backend with IN-MEMORY Postgres (pg-mem) and Redis
 * (ioredis-mock), so no database servers need to be installed. All data is lost on restart.
 * Never use in production:  `npm run dev:memory`
 */
const { newDb } = require('pg-mem');
const RedisMock = require('ioredis-mock');
const { setPool } = require('./db/pool');
const { setRedis } = require('./db/redis');
const { migrate } = require('./db/migrate');

(async () => {
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  setPool(pool);
  await migrate(pool);
  setRedis(new RedisMock());
  console.log('[dev-memory] Using in-memory Postgres + Redis (data is NOT persisted)');
  require('./server');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
