const { Pool } = require('pg');
const config = require('../config');

let pool = null;

function getPool() {
  if (!pool) {
    pool = new Pool({
      connectionString: config.DATABASE_URL,
      ssl: config.DATABASE_SSL ? { rejectUnauthorized: false } : undefined,
      max: 10,
    });
  }
  return pool;
}

/** Replace the pool (used by tests to inject an in-memory Postgres). */
function setPool(p) {
  pool = p;
}

const query = (text, params) => getPool().query(text, params);

/** Run fn(client) inside a transaction; commits on success, rolls back on error. */
async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

async function close() {
  if (pool) await pool.end();
  pool = null;
}

module.exports = { getPool, setPool, query, withTransaction, close };
