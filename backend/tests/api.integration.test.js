const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const h = require('./helpers');

let server;
beforeEach(async () => {
  await h.resetState();
  server = await h.startServer();
});
afterEach(() => server.close());

const creds = (n = 'alice') => ({ username: n, email: `${n}@example.com`, password: 'correct-horse-battery' });

test('register -> login -> me -> logout; token is revoked afterwards', async () => {
  const reg = await request(server.app).post('/api/auth/register').send(creds());
  assert.equal(reg.status, 201);
  assert.equal(reg.body.success, true);
  assert.ok(reg.body.data.user.id);
  assert.equal(reg.body.data.user.password_hash, undefined);
  assert.equal(reg.body.data.user.email, undefined);

  const login = await request(server.app).post('/api/auth/login').send({ identifier: 'ALICE', password: 'correct-horse-battery' });
  assert.equal(login.status, 200);
  assert.equal(login.body.data.user.id, reg.body.data.user.id, 'stable user id');
  const token = login.body.data.token;

  const me = await request(server.app).get('/api/me').set('Authorization', `Bearer ${token}`);
  assert.equal(me.status, 200);
  assert.equal(me.body.data.username, 'alice');
  assert.equal(me.body.data.status, 'offline');

  const out = await request(server.app).post('/api/auth/logout').set('Authorization', `Bearer ${token}`);
  assert.equal(out.status, 200);
  const again = await request(server.app).get('/api/me').set('Authorization', `Bearer ${token}`);
  assert.equal(again.status, 401);
});

test('passwords are stored as bcrypt hashes, never in plain text', async () => {
  await request(server.app).post('/api/auth/register').send(creds());
  const { rows } = await h.query('SELECT password_hash FROM users');
  assert.match(rows[0].password_hash, /^\$2[aby]\$/);
  assert.ok(!rows[0].password_hash.includes('correct-horse-battery'));
});

test('registration validates and sanitises input', async () => {
  const bad = [
    { ...creds(), username: 'a' },
    { ...creds(), username: 'has space' },
    { ...creds(), email: 'not-an-email' },
    { ...creds(), password: 'short' },
    { ...creds(), password: 'x'.repeat(73) },
    { ...creds(), isAdmin: true },
    { username: 'x' },
  ];
  for (const body of bad) {
    const res = await request(server.app).post('/api/auth/register').send(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
  }
  const ok = await request(server.app).post('/api/auth/register').send({ ...creds('Bob_1'), email: ' BOB@Example.COM ' });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.data.user.username, 'bob_1');
  const { rows } = await h.query('SELECT email FROM users');
  assert.equal(rows[0].email, 'bob@example.com');
});

test('duplicate registration -> 409; wrong password / unknown user -> identical 401', async () => {
  await request(server.app).post('/api/auth/register').send(creds());
  const dup = await request(server.app).post('/api/auth/register').send(creds());
  assert.equal(dup.status, 409);
  const wrong = await request(server.app).post('/api/auth/login').send({ identifier: 'alice', password: 'nope-nope-nope' });
  const unknown = await request(server.app).post('/api/auth/login').send({ identifier: 'ghost', password: 'nope-nope-nope' });
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.body, unknown.body);
});

test('auth endpoints are rate limited (429 + Retry-After)', async () => {
  let last;
  for (let i = 0; i < 9; i++) {
    last = await request(server.app).post('/api/auth/login').send({ identifier: 'x', password: 'y' });
  }
  assert.equal(last.status, 429);
  assert.equal(last.body.error.code, 'RATE_LIMITED');
  assert.ok(Number(last.headers['retry-after']) > 0);
});

test('protected routes reject missing, malformed and forged tokens', async () => {
  for (const [method, path] of [['get', '/api/me'], ['post', '/api/queue/join'], ['get', '/api/chats/current'],
    ['post', '/api/chats/11111111-1111-4111-8111-111111111111/end']]) {
    assert.equal((await request(server.app)[method](path)).status, 401, path);
    assert.equal((await request(server.app)[method](path).set('Authorization', 'Bearer garbage')).status, 401);
  }
  const jwt = require('jsonwebtoken');
  const forged = jwt.sign({ sub: 'x' }, 'wrong-secret-wrong-secret-wrong-secret', { jwtid: 'j' });
  assert.equal((await request(server.app).get('/api/me').set('Authorization', `Bearer ${forged}`)).status, 401);
});

test('malformed JSON, unknown routes and bad ids return the standard error envelope', async () => {
  const u = await h.makeUser('u');
  const auth = { Authorization: `Bearer ${u.token}` };
  const badJson = await request(server.app).post('/api/auth/login').set('Content-Type', 'application/json').send('{oops');
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.success, false);
  assert.equal((await request(server.app).get('/api/nope')).status, 401); // unauthenticated probes learn nothing about routes
  const nf = await request(server.app).get('/api/nope').set(auth);
  assert.equal(nf.status, 404);
  assert.equal(nf.body.error.code, 'NOT_FOUND');
  const badId = await request(server.app).post('/api/chats/not-a-uuid/end').set(auth);
  assert.equal(badId.status, 400);
});

test('REST queue endpoints require a live socket (presence) and enforce state rules', async () => {
  const a = await h.makeUser('a');
  const auth = { Authorization: `Bearer ${a.token}` };
  const noSock = await request(server.app).post('/api/queue/join').set(auth);
  assert.equal(noSock.status, 409);
  assert.equal(noSock.body.error.code, 'NOT_ONLINE');

  await h.connect(server, a.token);
  const j1 = await request(server.app).post('/api/queue/join').set(auth);
  assert.equal(j1.status, 202);
  const j2 = await request(server.app).post('/api/queue/join').set(auth);
  assert.equal(j2.status, 409);
  assert.equal(j2.body.error.code, 'ALREADY_QUEUED');
  assert.equal((await request(server.app).get('/api/queue/status').set(auth)).body.data.status, 'queued');
  assert.equal((await request(server.app).post('/api/queue/leave').set(auth)).body.data.wasQueued, true);
});

test('full REST chat flow: match, send, read, block, report, end; outsiders get 404', async () => {
  const a = await h.makeUser('a');
  const b = await h.makeUser('b');
  const o = await h.makeUser('o');
  const A = { Authorization: `Bearer ${a.token}` };
  const B = { Authorization: `Bearer ${b.token}` };
  const O = { Authorization: `Bearer ${o.token}` };
  const sa = (await h.connect(server, a.token)).socket;
  await h.connect(server, b.token);
  await h.connect(server, o.token);

  const matchedA = h.waitFor(sa, 'matched');
  await request(server.app).post('/api/queue/join').set(A);
  const j = await request(server.app).post('/api/queue/join').set(B);
  assert.equal(j.status, 201);
  const chatId = j.body.data.chatId;
  assert.equal((await matchedA).chatId, chatId);

  const sent = await request(server.app).post(`/api/chats/${chatId}/messages`).set(A).send({ content: 'hi there' });
  assert.equal(sent.status, 201);
  const hist = await request(server.app).get(`/api/chats/${chatId}/messages`).set(B);
  assert.deepEqual(hist.body.data.map((m) => [m.content, m.mine]), [['hi there', false]]);
  assert.ok(!JSON.stringify(hist.body).includes(a.id), 'partner id never exposed');
  assert.ok(!JSON.stringify(hist.body).includes(a.username));

  // Unauthorized access: a third user
  assert.equal((await request(server.app).get(`/api/chats/${chatId}/messages`).set(O)).status, 404);
  assert.equal((await request(server.app).post(`/api/chats/${chatId}/messages`).set(O).send({ content: 'x' })).status, 404);
  assert.equal((await request(server.app).post(`/api/chats/${chatId}/end`).set(O)).status, 404);
  assert.equal((await request(server.app).post(`/api/chats/${chatId}/block`).set(O)).status, 404);
  assert.equal((await request(server.app).post(`/api/chats/${chatId}/report`).set(O).send({ reason: 'spam' })).status, 404);

  // Client-supplied ids are rejected / ignored
  const spoof = await request(server.app).post(`/api/chats/${chatId}/messages`).set(A).send({ content: 'x', senderId: b.id });
  assert.equal(spoof.status, 400);

  const rep = await request(server.app).post(`/api/chats/${chatId}/report`).set(A).send({ reason: 'harassment' });
  assert.equal(rep.status, 201);
  assert.deepEqual(rep.body.data, { reported: true });
  assert.equal((await request(server.app).post(`/api/chats/${chatId}/report`).set(A).send({ reason: 'spam' })).status, 409);

  const end1 = await request(server.app).post(`/api/chats/${chatId}/end`).set(A);
  const end2 = await request(server.app).post(`/api/chats/${chatId}/end`).set(B);
  assert.equal(end1.status, 200);
  assert.equal(end2.status, 200);
  assert.equal(end2.body.data.alreadyEnded, true);
  const after = await request(server.app).post(`/api/chats/${chatId}/messages`).set(B).send({ content: 'late' });
  assert.equal(after.status, 409);
  assert.equal(after.body.error.code, 'CHAT_ENDED');

  const blk = await request(server.app).post(`/api/chats/${chatId}/block`).set(B);
  assert.deepEqual(blk.body.data, { blocked: true });
});

test('API surface has no endpoint that exposes reports to anyone', async () => {
  const u = await h.makeUser('u');
  for (const path of ['/api/reports', '/api/admin/reports', '/api/users/1/reports']) {
    assert.equal((await request(server.app).get(path).set('Authorization', `Bearer ${u.token}`)).status, 404);
  }
});

test('CORS: allowed origin is echoed, unknown origin gets no CORS headers', async () => {
  const good = await request(server.app).get('/api/health').set('Origin', 'http://localhost:5173');
  assert.equal(good.headers['access-control-allow-origin'], 'http://localhost:5173');
  const bad = await request(server.app).get('/api/health').set('Origin', 'https://evil.example');
  assert.equal(bad.status, 403);
  assert.equal(bad.headers['access-control-allow-origin'], undefined);
});
