const http = require('http');
const config = require('./config');
const logger = require('./logger');
const { prepareStorage } = require('./db/bootstrap');
const { createApp } = require('./app');
const { initSockets } = require('./sockets');
const chatService = require('./services/chatService');
const db = require('./db/pool');
const redis = require('./db/redis');

async function main() {
  await prepareStorage(); // falls back to in-memory storage outside production if PG/Redis are down

  const app = createApp();
  const server = http.createServer(app);
  const io = initSockets(server);

  // Ends chats whose participant stayed disconnected past the grace period.
  // (Idempotent, so running it on several instances is safe.)
  const reaper = setInterval(() => {
    chatService.reapStaleChats().catch((err) => logger.error({ err }, 'reaper failed'));
  }, config.REAPER_INTERVAL_SECONDS * 1000);

  server.listen(config.PORT, () => logger.info({ port: config.PORT }, 'Backend listening'));

  async function shutdown(signal) {
    logger.info({ signal }, 'shutting down');
    clearInterval(reaper);
    io.close();
    server.close();
    await Promise.allSettled([db.close(), redis.close()]);
    process.exit(0);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandledRejection'));
main().catch((err) => {
  logger.error({ err }, 'failed to start');
  process.exit(1);
});
