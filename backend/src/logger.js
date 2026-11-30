const pino = require('pino');
const config = require('./config');

module.exports = pino({
  level: config.NODE_ENV === 'test' ? 'silent' : config.LOG_LEVEL,
  redact: ['req.headers.authorization', 'req.headers.cookie', 'password', '*.password', '*.password_hash'],
});
