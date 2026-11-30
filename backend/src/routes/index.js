const express = require('express');
const config = require('../config');
const { schemas } = require('../validators/schemas');
const { validate, authenticate, rateLimit } = require('../middleware');
const { auth, queue, chats } = require('../controllers');

const router = express.Router();

router.get('/health', (_req, res) => res.json({ success: true, data: { status: 'ok' } }));

// Brute-force protection on credential endpoints (per client IP).
const authLimit = rateLimit('auth', config.AUTH_RATE_LIMIT_MAX, config.AUTH_RATE_LIMIT_WINDOW_SECONDS, 'ip');
router.post('/auth/register', authLimit, validate({ body: schemas.register }), auth.register);
router.post('/auth/login', authLimit, validate({ body: schemas.login }), auth.login);

// Everything below requires a valid, non-revoked token and is rate limited per user.
router.use(authenticate);
router.use(rateLimit('api', config.API_RATE_LIMIT_MAX, config.API_RATE_LIMIT_WINDOW_SECONDS, 'user'));

router.post('/auth/logout', auth.logout);
router.get('/me', auth.me);

router.post('/queue/join', queue.join);
router.post('/queue/leave', queue.leave);
router.get('/queue/status', queue.status);

const chatId = validate({ params: schemas.chatIdParam });
const sensitive = rateLimit('sensitive', 10, 60, 'user'); // block / report
router.get('/chats/current', chats.current);
router.get('/chats/:chatId/messages', validate({ params: schemas.chatIdParam, query: schemas.messagesQuery }), chats.messages);
router.post('/chats/:chatId/messages', validate({ params: schemas.chatIdParam, body: schemas.sendMessage }), chats.send);
router.post('/chats/:chatId/end', chatId, chats.end);
router.post('/chats/:chatId/skip', validate({ params: schemas.chatIdParam, body: schemas.restSkip }), chats.skip);
router.post('/chats/:chatId/block', sensitive, chatId, chats.block);
router.delete('/chats/:chatId/block', sensitive, chatId, chats.unblock);
router.post('/chats/:chatId/report', sensitive, validate({ params: schemas.chatIdParam, body: schemas.report }), chats.report);

module.exports = router;
