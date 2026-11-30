// Test harness: in-memory Postgres (pg-mem) + in-memory Redis (ioredis-mock, with Lua support).
// Must be required BEFORE any src/ module so the env is in place when config loads.
process.env.NODE_ENV = 'test';
process.env.CORS_ORIGINS = 'http://localhost:5173';
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123456';
process.env.BCRYPT_ROUNDS = '4';
process.env.AUTH_RATE_LIMIT_MAX = process.env.AUTH_RATE_LIMIT_MAX || '8';

const http = require('http');
const { newDb } = require('pg-mem');
const RedisMock = require('ioredis-mock');
const { io: ioClient } = require('socket.io-client');

const { setPool, query } = require('../src/db/pool');
const { setRedis } = require('../src/db/redis');
const { migrate } = require('../src/db/migrate');
const { createApp } = require('../src/app');
const { initSockets } = require('../src/sockets');
const notifier = require('../src/services/notifier');
const authService = require('../src/services/authService');
const presenceService = require('../src/services/presenceService');

let redis;

/** Fresh database + Redis for every test. */
async function resetState() {
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  setPool(pool);
  await migrate(pool);
  redis = new RedisMock();
  await redis.flushall();
  setRedis(redis);
  notifier.setIo(null);
  return { pool, redis };
}

/** Start the real Express + Socket.IO stack on an ephemeral port. */
async function startServer() {
  const app = createApp();
  const server = http.createServer(app);
  const io = initSockets(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const sockets = [];
  return {
    app, server, io, url, sockets,
    async close() {
      sockets.forEach((s) => s.close());
      io.close();
      await new Promise((r) => server.close(r));
      notifier.setIo(null);
    },
  };
}

let counter = 0;
/** Create a user straight through the service (fast) and return {id, token, username}. */
async function makeUser(name) {
  const username = `${name || "user"}_zz${++counter}`; // "zz" can never occur inside a hex uuid or ISO date, so leak assertions are unambiguous
  const { user, token } = await authService.register({
    username, email: `${username}@example.com`, password: 'correct-horse-battery',
  });
  return { id: user.id, username, token };
}

/** Make a user "online" without a socket (unit tests). */
async function makeOnlineUser(name) {
  const u = await makeUser(name);
  await presenceService.touch(u.id);
  return u;
}

/** Connect a Socket.IO client and wait until the server confirms the connection. */
function connect(server, token) {
  const socket = ioClient(server.url, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
  server.sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('connected', (info) => resolve({ socket, info }));
    socket.once('connect_error', reject);
  });
}

const emit = (socket, event, payload) =>
  new Promise((resolve) => socket.emit(event, payload, resolve));

/** Resolve with the next `event` payload, or reject after timeout. */
function waitFor(socket, event, ms = 2000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for "${event}"`)), ms);
    socket.once(event, (p) => { clearTimeout(t); resolve(p); });
  });
}

/** Resolves true if the event does NOT arrive within ms. */
function expectNo(socket, event, ms = 250) {
  return new Promise((resolve, reject) => {
    const h = () => reject(new Error(`unexpected "${event}"`));
    socket.once(event, h);
    setTimeout(() => { socket.off(event, h); resolve(true); }, ms);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const redisClient = () => redis;

module.exports = {
  resetState, startServer, makeUser, makeOnlineUser, connect, emit, waitFor, expectNo, sleep, query, redisClient,
};
