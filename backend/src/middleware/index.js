const config = require('../config');
const logger = require('../logger');
const { AppError, E } = require('../utils/AppError');
const { fail } = require('../utils/response');
const authService = require('../services/authService');
const rateLimiter = require('../services/rateLimiter');

/** Parse + sanitise req.body / req.params / req.query with zod; results land on req.valid. */
const validate = (parts) => (req, _res, next) => {
  req.valid = {};
  for (const [part, schema] of Object.entries(parts)) {
    const result = schema.safeParse(req[part] ?? {});
    if (!result.success) {
      return next(E.validation(result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message }))));
    }
    req.valid[part] = result.data;
  }
  next();
};

/** Verifies the Bearer token. The user id ALWAYS comes from the token, never from the client. */
async function authenticate(req, _res, next) {
  const header = req.get('authorization') || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) return next(E.unauthorized());
  try {
    req.user = await authService.verifyToken(token);
    next();
  } catch (err) {
    next(err);
  }
}

/** Fixed-window limiter. keyBy: 'ip' (before auth) or 'user' (after authenticate). */
const rateLimit = (name, max, windowSeconds, keyBy = 'ip') => async (req, res, next) => {
  try {
    const id = keyBy === 'user' ? req.user.id : req.ip;
    const r = await rateLimiter.consume(name, id, max, windowSeconds);
    res.set('RateLimit-Remaining', String(r.remaining));
    if (!r.allowed) throw E.tooMany(r.retryAfter);
    next();
  } catch (err) {
    next(err);
  }
};

const notFound = (_req, _res, next) => next(E.notFound('Route not found'));

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  if (err.type === 'entity.parse.failed') err = E.badRequest('Malformed JSON body');
  if (err.type === 'entity.too.large') err = new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
  if (err.message === 'CORS origin not allowed') err = E.forbidden('Origin not allowed');

  if (err instanceof AppError) {
    if (err.details && err.details.retryAfter) res.set('Retry-After', String(err.details.retryAfter));
    return res.status(err.status).json(fail(err.code, err.message, err.details));
  }
  (req.log || logger).error({ err }, 'unhandled error');
  // Never leak internals to the client.
  res.status(500).json(fail('INTERNAL_ERROR', config.isProd ? 'Internal server error' : err.message));
}

module.exports = { validate, authenticate, rateLimit, notFound, errorHandler };
