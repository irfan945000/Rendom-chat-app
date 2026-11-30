const Redis = require('ioredis');
const { Pool } = require('pg');
const config = require('../config');
const logger = require('../logger');
const { setPool } = require('./pool');
const { setRedis } = require('./redis');
const { migrate } = require('./migrate');

async function redisReachable() {
  const r = new Redis(config.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null, connectTimeout: 1500 });
  r.on('error', () => {});
  try { await r.connect(); await r.ping(); return true; } catch { return false; } finally { r.disconnect(); }
}

async function postgresReachable() {
  const p = new Pool({ connectionString: config.DATABASE_URL, connectionTimeoutMillis: 1500, max: 1 });
  p.on('error', () => {});
  try { await p.query('SELECT 1'); return true; } catch { return false; } finally { await p.end().catch(() => {}); }
}

/** Swap in in-memory Postgres (pg-mem) + Redis (ioredis-mock). Development only; data is lost on restart. */
async function useInMemory() {
  const { newDb } = require('pg-mem');
  const RedisMock = require('ioredis-mock');
  const pool = new (newDb().adapters.createPg().Pool)();
  setPool(pool);
  await migrate(pool);
  setRedis(new RedisMock());
}

/**
 * Called before the server starts. In production, real services are required (we do nothing and let
 * connection errors surface). Elsewhere, if Postgres or Redis cannot be reached we fall back to the
 * in-memory stand-ins so `npm run dev` works on a machine with neither installed.
 * Disable with USE_IN_MEMORY=false.
 */
async function prepareStorage() {
  if (config.isProd || process.env.USE_IN_MEMORY === 'false') return 'real';
  const [pg, redis] = await Promise.all([postgresReachable(), redisReachable()]);
  if (pg && redis) return 'real';
  await useInMemory();
  logger.warn(
    { postgres: pg, redis: redis },
    'Postgres/Redis not reachable -> using IN-MEMORY storage. Data is NOT persisted and is lost on restart. ' +
      'Install and start PostgreSQL + Redis (see README) for real storage.'
  );
  console.warn('\n[dev] Postgres/Redis not reachable: running with IN-MEMORY storage (data lost on restart)\n');
  return 'memory';
}

module.exports = { prepareStorage, useInMemory };
