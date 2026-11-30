require('dotenv').config();
const { z } = require('zod');

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');
const int = (def) => z.coerce.number().int().positive().default(def);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int(3000),
  LOG_LEVEL: z.string().default('info'),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  CORS_ORIGINS: z.string().min(1, 'CORS_ORIGINS must list at least one origin'),
  DATABASE_URL: z.string().default('postgres://localhost:5432/random_chat'),
  DATABASE_SSL: bool.default(false),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('12h'),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),
  PRESENCE_TTL_SECONDS: int(45),
  DISCONNECT_GRACE_SECONDS: int(30),
  REAPER_INTERVAL_SECONDS: int(5),
  AUTH_RATE_LIMIT_MAX: int(10),
  AUTH_RATE_LIMIT_WINDOW_SECONDS: int(900),
  API_RATE_LIMIT_MAX: int(120),
  API_RATE_LIMIT_WINDOW_SECONDS: int(60),
  MESSAGE_RATE_LIMIT_MAX: int(20),
  MESSAGE_RATE_LIMIT_WINDOW_SECONDS: int(10),
  MESSAGE_MAX_LENGTH: int(2000),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const msg = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
  throw new Error(`Invalid environment configuration:\n${msg}`);
}
const env = parsed.data;

module.exports = {
  ...env,
  isProd: env.NODE_ENV === 'production',
  corsOrigins: env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
};
