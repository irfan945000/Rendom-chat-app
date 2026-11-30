# Random Chat – Backend

Node.js + Express + PostgreSQL + Redis + Socket.IO backend for anonymous one-on-one random chat.

## Architecture

```
src/
  app.js            Express app (helmet, explicit CORS, JSON limit, routes, error handler)
  server.js         HTTP server + Socket.IO + stale-chat reaper + graceful shutdown (listens on process.env.PORT)
  config.js         Validated environment configuration (fails fast on missing/weak secrets)
  routes/           URL -> middleware -> controller wiring
  controllers/      Thin HTTP adapters (no business rules)
  services/         ALL business rules (auth, matchmaking, chat, presence, block, report, rate limiter)
  middleware/       validate, authenticate, rateLimit, notFound, errorHandler
  validators/       zod schemas (validation + sanitisation)
  sockets/          Socket.IO auth, event handlers (call the same services as REST)
  db/               pg pool, redis client, migration runner, Redis key catalogue
migrations/         Plain SQL migrations
tests/              node:test unit + integration tests
```

Services never talk to sockets directly; they call `services/notifier`, which the socket layer wires to Socket.IO.
REST and Socket.IO therefore share exactly the same rules.

### What lives where

| PostgreSQL (durable, source of truth) | Redis (ephemeral / coordination) |
|---|---|
| `users` (hashed passwords) | `presence:{userId}` – `online` \| `queued` \| `in_chat`, **TTL** refreshed by heartbeats |
| `chat_sessions` (who, status, who ended it, why, timestamps) | `mm:queue` – ZSET of waiting users ordered by join time |
| `chat_participants` (+ partial unique index: one active chat per user) | `chat:active:{userId}` – pointer to the current chat (fast lookups; rebuilt from Postgres if lost) |
| `messages` (chat, sender, content, timestamp) | `jwt:deny:{jti}` – logout denylist, TTL = remaining token life |
| `blocks`, `reports` | `rl:*` – rate-limit counters |

### Database schema (see `migrations/001_init.sql`)

- **users**(id, username, email, password_hash, created_at) – unique username/email
- **chat_sessions**(id, user_a, user_b, status `active|ended`, ended_by, end_reason, created_at, ended_at)
- **chat_participants**(chat_id, user_id, is_active) – `UNIQUE (user_id) WHERE is_active` guarantees a user can't be in two active chats, even if Redis is wrong
- **messages**(id, chat_id, sender_id, content, created_at) – index `(chat_id, id)`
- **blocks**(blocker_id, blocked_id, created_at) – PK pair, index on `blocked_id`
- **reports**(id, reporter_id, reported_id, chat_id, reason, details, created_at) – one report per reporter per chat

### How the key guarantees work

- **Race-free matchmaking.** Joining the queue is a single Redis Lua script (`JOIN_OR_MATCH`). Redis runs a script
  to completion, so two simultaneous requests can never claim the same waiter. In one atomic step it checks the
  joiner (online? already queued? already in a chat?), scans the oldest waiters (FIFO), skips self / blocked /
  offline / inconsistent entries, and either claims a partner (removes them from the queue, sets both chat pointers
  and `in_chat` presence) or enqueues the joiner. Postgres then persists the session in a transaction; if that
  fails, the Redis half is rolled back.
- **Blocks.** The user's blocked set (both directions) is read from Postgres and passed to the script. Because a
  block could land between that read and the match, `createChat` re-checks blocks inside its transaction.
- **Presence.** A socket connect sets `online` with a TTL; the client sends `presence:heartbeat` (every ~15 s)
  to refresh it. On the user's *last* socket closing: a queued user is removed from the queue immediately and goes
  offline; a user in a chat keeps `in_chat` but the key's TTL drops to `DISCONNECT_GRACE_SECONDS`.
- **Reconnects.** Reconnecting within the grace period resumes the *same* chat (`connected` / `chat:resumed`
  events, partner gets `partner:reconnected`); no new session is created. A reaper (every `REAPER_INTERVAL_SECONDS`)
  ends active chats whose participant's presence key has expired (`end_reason = disconnected`).
- **Ending/skipping.** `UPDATE … WHERE status='active'` makes ending atomic and idempotent: the first caller wins
  and both users get exactly one `chat:ended`; repeats return `alreadyEnded: true` with no error and no duplicate event.
- **Privacy.** Users are never addressed by id: block/report/end operate on a `chatId` the caller belongs to. Messages
  show only `mine: true|false`. Non-participants get `404` (existence is not confirmed). There is no endpoint that
  reads reports, so a reported user cannot learn who reported them.
- **Auth.** bcrypt (cost 12 by default), HS256 JWTs signed with `JWT_SECRET`, `jti` denylist for logout. The user id
  always comes from the verified token; extra client-supplied fields (`userId`, `senderId`…) are rejected by strict schemas.

## Setup

Requirements: Node 20+, PostgreSQL 14+, Redis 6+.

```bash
cd backend
npm install
cp .env.example .env        # then edit: DATABASE_URL, REDIS_URL, CORS_ORIGINS, JWT_SECRET
# generate a secret:
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"

createdb random_chat        # or create the database however you like
npm run migrate             # applies migrations/*.sql (tracked in schema_migrations)
npm run dev                 # nodemon   |   npm start for production
```

Quick local infrastructure with Docker:

```bash
docker run -d --name chat-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=random_chat -p 5432:5432 postgres:16
docker run -d --name chat-redis -p 6379:6379 redis:7
```

## Tests

```bash
npm test
```

Tests need **no external services**: they use `pg-mem` (in-memory Postgres) and `ioredis-mock` (in-memory Redis with
Lua), and integration tests start the real Express + Socket.IO stack on an ephemeral port.
Coverage includes duplicate queue requests, self-match, blocked users (both directions and the block-during-match
race), simultaneous matching (20 users / odd counts / two joiners racing for one waiter), disconnects (queued, in-chat,
second tab, reaper), reconnect/resume, skip/end idempotency, unauthorized chat access over REST and sockets, spoofed
ids, validation, rate limits, password hashing, token revocation and CORS.

> Caveat: pg-mem does not implement `ROLLBACK` and has a partial-index planner bug (documented in the tests), and
> ioredis-mock executes Lua single-threaded in-process. Redis' real atomic-script guarantee and Postgres'
> transaction rollback are relied upon in production but are not exercised against the real servers by this suite.
> Run the suite once against real services before launch.

## API

All responses use one envelope: `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message", "details?" } }`.
Authenticated routes need `Authorization: Bearer <token>`.

| Method & path | Purpose | Success |
|---|---|---|
| `POST /api/auth/register` `{username,email,password}` | Create account | 201 `{user,token}` |
| `POST /api/auth/login` `{identifier,password}` (username or email) | Log in | 200 `{user,token}` |
| `POST /api/auth/logout` | Revoke token, leave queue, end active chat, drop sockets | 200 |
| `GET /api/me` | Own profile + presence | 200 |
| `POST /api/queue/join` | Join queue / match instantly | 202 `queued` or 201 `matched {chatId}` |
| `POST /api/queue/leave` | Leave queue | 200 |
| `GET /api/queue/status` | `online` \| `queued` \| `in_chat` | 200 |
| `GET /api/chats/current` | Active chat or `null` | 200 |
| `GET /api/chats/:chatId/messages?before=&limit=` | History (participants only) | 200 |
| `POST /api/chats/:chatId/messages` `{content}` | Send message | 201 |
| `POST /api/chats/:chatId/end` | End chat (idempotent) | 200 |
| `POST /api/chats/:chatId/skip` `{requeue?}` | End and optionally requeue | 200 |
| `POST /api/chats/:chatId/block` / `DELETE …/block` | Block / unblock the partner of that chat | 200 |
| `POST /api/chats/:chatId/report` `{reason,details?}` | Report the partner | 201 |
| `GET /api/health` | Liveness | 200 |

Error codes: `VALIDATION_ERROR`/`BAD_REQUEST` 400, `UNAUTHORIZED` 401, `NOT_FOUND` 404 (also for chats you are not in),
`ACCOUNT_EXISTS` / `ALREADY_QUEUED` / `ALREADY_IN_CHAT` / `NOT_ONLINE` / `CHAT_ENDED` / `ALREADY_REPORTED` 409,
`RATE_LIMITED` 429 (with `Retry-After`), `INTERNAL_ERROR` 500.
Report reasons: `harassment spam inappropriate_content hate_speech underage other`.

### Example requests

```bash
curl -X POST localhost:3000/api/auth/register -H 'Content-Type: application/json' \
  -d '{"username":"alice","email":"alice@example.com","password":"correct-horse-battery"}'

TOKEN=$(curl -s -X POST localhost:3000/api/auth/login -H 'Content-Type: application/json' \
  -d '{"identifier":"alice","password":"correct-horse-battery"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).data.token')

curl -X POST localhost:3000/api/queue/join -H "Authorization: Bearer $TOKEN"
curl -X POST localhost:3000/api/chats/$CHAT_ID/messages -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"content":"hello!"}'
curl -X POST localhost:3000/api/chats/$CHAT_ID/report -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"reason":"harassment","details":"rude messages"}'
```

### Socket.IO

```js
import { io } from 'socket.io-client';
const socket = io('http://localhost:3000', { auth: { token } });   // token from login

socket.on('connected', ({ status, chatId }) => {});     // status online | in_chat (chatId present when resuming)
socket.on('matched', ({ chatId }) => {});
socket.on('chat:message', ({ id, chatId, mine, content, createdAt }) => {});
socket.on('chat:ended', ({ chatId, reason, endedBy }) => {});  // endedBy: you | partner | system
socket.on('partner:disconnected', ({ chatId }) => {});
socket.on('partner:reconnected', ({ chatId }) => {});
socket.on('queue:status', ({ status, reason }) => {});  // e.g. a match failed to persist; you're back to online

setInterval(() => socket.emit('presence:heartbeat'), 15000);    // must be < PRESENCE_TTL_SECONDS

// Every client->server event takes an ack callback returning the same { success, data | error } envelope.
socket.emit('queue:join', null, (res) => {});
socket.emit('queue:leave', null, (res) => {});
socket.emit('chat:message', { chatId, content: 'hi' }, (res) => {});
socket.emit('chat:end',  { chatId }, (res) => {});
socket.emit('chat:skip', { chatId, requeue: true }, (res) => {});
```

A socket connection is what makes a user "online"; `queue/join` over REST returns `409 NOT_ONLINE` without one.

## Assumptions and limitations (not implemented)

- **Single Socket.IO node by default.** For several instances add `@socket.io/redis-adapter` (rooms/`fetchSockets`
  are already used in an adapter-compatible way) and sticky sessions. The reaper is idempotent and safe to run on every node.
- **Matching is FIFO over the oldest 100 waiters.** If all 100 are ineligible for a joiner (blocked etc.), the joiner
  waits until later arrivals. No interest/language/region preferences.
- **Block ends an active chat** with the blocked partner (`end_reason = blocked`). Unblocking is by `chatId` (the only
  handle users have), and there is no "list my blocked users" endpoint (it would expose identities).
- **Logout ends the user's active chat** and disconnects all their sockets (including other devices).
- **If persisting a match fails** (DB error / lost block race) both users are returned to `online`, not re-queued;
  the partner receives `queue:status` and the client should re-join.
- **No moderation tooling:** reports are stored write-only; there is no admin API, auto-ban, or review workflow.
- **Not implemented:** email verification, password reset, refresh tokens, account deletion, typing indicators, read
  receipts, message edit/delete, media, profanity filtering, per-user data export, a metrics endpoint.
- **Account enumeration:** registration returns `409` for an existing username/email (login does not leak).
- **Output encoding is the client's job:** messages are stored as sanitised plain text (control characters stripped),
  not HTML-escaped; render them as text, never as HTML.
- **Rate limits** are fixed-window counters in Redis (per IP for auth, per user otherwise). Set `TRUST_PROXY` correctly
  behind a proxy or all clients will share one IP.
