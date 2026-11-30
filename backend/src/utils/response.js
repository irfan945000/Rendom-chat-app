// Every REST response and socket ack uses this envelope.
const ok = (data = null) => ({ success: true, data });
const fail = (code, message, details) => ({
  success: false,
  error: { code, message, ...(details !== undefined ? { details } : {}) },
});
module.exports = { ok, fail };
