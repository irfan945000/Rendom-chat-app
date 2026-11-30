const { z } = require('zod');
const config = require('../config');

// Strip control characters (keeps \n and \t), normalise unicode, trim.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const clean = (s) => s.normalize('NFC').replace(CONTROL, '').trim();

const uuid = z.string().uuid({ message: 'Must be a valid id' });

const username = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_]{3,20}$/, '3-20 characters: letters, numbers, underscore')
  .transform((s) => s.toLowerCase());

const email = z
  .string()
  .trim()
  .max(254)
  .email('Must be a valid email address')
  .transform((s) => s.toLowerCase());

// bcrypt only uses the first 72 BYTES, so cap at 72 to avoid silent truncation.
const password = z
  .string()
  .min(8, 'At least 8 characters')
  .refine((s) => Buffer.byteLength(s) <= 72, 'At most 72 bytes');

const messageContent = z
  .string()
  .transform(clean)
  .pipe(z.string().min(1, 'Message cannot be empty').max(config.MESSAGE_MAX_LENGTH, `At most ${config.MESSAGE_MAX_LENGTH} characters`));

const REPORT_REASONS = ['harassment', 'spam', 'inappropriate_content', 'hate_speech', 'underage', 'other'];

const schemas = {
  register: z.object({ username, email, password }).strict(),
  login: z
    .object({
      identifier: z.string().trim().min(1).max(254).transform((s) => s.toLowerCase()),
      password: z.string().min(1).max(200),
    })
    .strict(),
  chatIdParam: z.object({ chatId: uuid }),
  sendMessage: z.object({ content: messageContent }).strict(),
  socketMessage: z.object({ chatId: uuid, content: messageContent }).strict(),
  socketChatId: z.object({ chatId: uuid }).strict(),
  socketSkip: z.object({ chatId: uuid, requeue: z.boolean().optional() }).strict(),
  restSkip: z.object({ requeue: z.boolean().optional() }).strict(),
  messagesQuery: z.object({
    before: z.string().regex(/^\d+$/).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  }),
  report: z
    .object({
      reason: z.enum(REPORT_REASONS),
      details: z.string().transform(clean).pipe(z.string().max(1000)).optional(),
    })
    .strict(),
  empty: z.object({}).strict().optional(),
};

module.exports = { schemas, REPORT_REASONS };
