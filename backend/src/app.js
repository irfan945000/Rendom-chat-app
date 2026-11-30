const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const pinoHttp = require('pino-http');
const config = require('./config');
const logger = require('./logger');
const routes = require('./routes');
const { notFound, errorHandler } = require('./middleware');

/** Explicit allow-list CORS (shared with Socket.IO). Requests without an Origin (curl, server-to-server) pass. */
const corsOptions = {
  origin(origin, cb) {
    if (!origin || config.corsOrigins.includes(origin)) return cb(null, true);
    cb(new Error('CORS origin not allowed'));
  },
  methods: ['GET', 'POST', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  maxAge: 600,
};

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.TRUST_PROXY);
  app.use(helmet());
  app.use(cors(corsOptions));
  app.use(pinoHttp({ logger }));
  app.use(express.json({ limit: '10kb' }));
  app.get('/', (_req, res) =>
    res.json({ success: true, data: { service: 'random-chat-backend', status: 'ok', health: '/api/health' } })
  );
  app.use('/api', routes);
  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp, corsOptions };
