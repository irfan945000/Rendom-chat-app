const { randomUUID } = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { query } = require('../db/pool');
const { getRedis } = require('../db/redis');
const keys = require('../db/keys');
const config = require('../config');
const { E } = require('../utils/AppError');
const chatService = require('./chatService');
const matchmakingService = require('./matchmakingService');
const notifier = require('./notifier');

// Compared against when the account doesn't exist so login timing doesn't reveal which accounts exist.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', config.BCRYPT_ROUNDS);

const publicUser = (u) => ({ id: u.id, username: u.username, createdAt: u.created_at });

function signToken(userId) {
  const jti = randomUUID();
  const token = jwt.sign({ sub: userId }, config.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: config.JWT_EXPIRES_IN,
    jwtid: jti,
  });
  return token;
}

async function register({ username, email, password }) {
  const hash = await bcrypt.hash(password, config.BCRYPT_ROUNDS);
  const id = randomUUID();
  try {
    const { rows } = await query(
      'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4) RETURNING id, username, created_at',
      [id, username, email, hash]
    );
    return { user: publicUser(rows[0]), token: signToken(id) };
  } catch (err) {
    if (err.code === '23505') throw E.conflict('ACCOUNT_EXISTS', 'Username or email is already in use');
    throw err;
  }
}

async function login({ identifier, password }) {
  const { rows } = await query('SELECT * FROM users WHERE username = $1 OR email = $1', [identifier]);
  const user = rows[0];
  const valid = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !valid) throw E.unauthorized('Invalid credentials');
  return { user: publicUser(user), token: signToken(user.id) };
}

/** Verifies signature/expiry and that the token has not been revoked by logout. */
async function verifyToken(token) {
  let claims;
  try {
    claims = jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] });
  } catch (_) {
    throw E.unauthorized('Invalid or expired token');
  }
  if (await getRedis().exists(keys.denyToken(claims.jti))) throw E.unauthorized('Token has been revoked');
  return { id: claims.sub, jti: claims.jti, exp: claims.exp };
}

async function logout({ id, jti, exp }) {
  const ttl = Math.max(1, exp - Math.floor(Date.now() / 1000));
  await getRedis().set(keys.denyToken(jti), '1', 'EX', ttl);
  await matchmakingService.leave(id);
  await chatService.endActiveChatForUser(id, 'logout');
  notifier.disconnectUser(id);
  return { loggedOut: true };
}

async function getProfile(userId) {
  const { rows } = await query('SELECT id, username, created_at FROM users WHERE id = $1', [userId]);
  if (!rows[0]) throw E.notFound('User not found');
  return publicUser(rows[0]);
}

module.exports = { register, login, verifyToken, logout, getProfile };
