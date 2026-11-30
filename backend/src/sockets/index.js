const { Server } = require('socket.io');
const config = require('../config');
const logger = require('../logger');
const { AppError, E } = require('../utils/AppError');
const { ok, fail } = require('../utils/response');
const { schemas } = require('../validators/schemas');
const authService = require('../services/authService');
const matchmakingService = require('../services/matchmakingService');
const chatService = require('../services/chatService');
const presenceService = require('../services/presenceService');
const connectionService = require('../services/connectionService');
const rateLimiter = require('../services/rateLimiter');
const notifier = require('../services/notifier');

/**
 * Wrap a socket event: re-checks the token has not expired, rate-limits, validates the
 * payload, runs the service call as the AUTHENTICATED user (never a client-supplied id),
 * and replies through the ack callback with the same envelope as REST.
 */
function on(socket, event, schema, handler) {
  socket.on(event, async (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    try {
      const { id, exp } = socket.data.user;
      if (exp * 1000 <= Date.now()) {
        socket.disconnect(true);
        throw E.unauthorized('Token expired');
      }
      await rateLimiter.enforce('sock', id, 60, 10);
      let data = payload;
      if (schema) {
        const r = schema.safeParse(payload ?? {});
        if (!r.success) {
          throw E.validation(r.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
        }
        data = r.data;
      }
      reply(ok(await handler(id, data)));
    } catch (err) {
      if (err instanceof AppError) return reply(fail(err.code, err.message, err.details));
      logger.error({ err, event }, 'socket handler error');
      reply(fail('INTERNAL_ERROR', 'Internal server error'));
    }
  });
}

function initSockets(httpServer) {
  const io = new Server(httpServer, {
    cors: { origin: config.corsOrigins, methods: ['GET', 'POST'] },
    maxHttpBufferSize: 16 * 1024,
  });
  notifier.setIo(io);

  // Authentication: token is supplied in the handshake and verified before the connection is accepted.
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token || typeof token !== 'string') throw E.unauthorized();
      socket.data.user = await authService.verifyToken(token);
      next();
    } catch (err) {
      next(new Error(err instanceof AppError ? err.message : 'Authentication failed'));
    }
  });

  io.on('connection', async (socket) => {
    const userId = socket.data.user.id;
    socket.join(notifier.userRoom(userId));
    // Register every listener synchronously, BEFORE any await, so early events are never missed.
    on(socket, 'presence:heartbeat', null, async (id) => ({ status: await presenceService.touch(id) }));
    on(socket, 'queue:join', null, (id) => matchmakingService.join(id));
    on(socket, 'queue:leave', null, (id) => matchmakingService.leave(id));
    on(socket, 'queue:status', null, (id) => matchmakingService.status(id));
    on(socket, 'chat:message', schemas.socketMessage, (id, d) => chatService.sendMessage(id, d.chatId, d.content));
    on(socket, 'chat:end', schemas.socketChatId, (id, d) => chatService.endChat(id, d.chatId, 'ended'));
    on(socket, 'chat:skip', schemas.socketSkip, (id, d) => matchmakingService.skip(id, d.chatId, d.requeue));

    socket.on('disconnect', async () => {
      try {
        await connectionService.onDisconnect(userId);
      } catch (err) {
        logger.error({ err }, 'onDisconnect failed');
      }
    });

    try {
      const { status, chatId } = await connectionService.onConnect(userId);
      socket.emit('connected', { status, ...(chatId ? { chatId } : {}) });
      if (chatId) socket.emit('chat:resumed', { chatId });
    } catch (err) {
      logger.error({ err }, 'onConnect failed');
    }
  });

  return io;
}

module.exports = { initSockets };
