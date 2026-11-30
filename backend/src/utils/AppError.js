class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const E = {
  badRequest: (msg = 'Bad request', details) => new AppError(400, 'BAD_REQUEST', msg, details),
  validation: (details) => new AppError(400, 'VALIDATION_ERROR', 'Invalid input', details),
  unauthorized: (msg = 'Authentication required') => new AppError(401, 'UNAUTHORIZED', msg),
  forbidden: (msg = 'Forbidden') => new AppError(403, 'FORBIDDEN', msg),
  notFound: (msg = 'Not found') => new AppError(404, 'NOT_FOUND', msg),
  conflict: (code, msg) => new AppError(409, code, msg),
  tooMany: (retryAfter) => new AppError(429, 'RATE_LIMITED', 'Too many requests', { retryAfter }),
};

module.exports = { AppError, E };
