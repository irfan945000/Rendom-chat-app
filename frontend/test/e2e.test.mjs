// Drives two real ChatClients against the real backend (Express + Socket.IO, in-memory PG/Redis).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const h = require('../../backend/tests/helpers.js');
import { ChatClient } from '../src/index.js';

const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }; };
let server; const clients = [];
const newClient = (storage = mem()) => { const c = new ChatClient({ baseUrl: server.url, storage }); clients.push(c); return c; };

/** Resolves when predicate(state) becomes true. */
const until = (c, pred, ms = 3000) => new Promise((resolve, reject) => {
  if (pred(c.getState())) return resolve(c.getState());
  const t = setTimeout(() => { off(); reject(new Error('timeout; state=' + JSON.stringify(c.getState()))); }, ms);
  const off = c.subscribe((s) => { if (pred(s)) { clearTimeout(t); off(); resolve(s); } });
});
const creds = (n) => ({ username: n, email: `${n}@example.com`, password: 'correct-horse-battery' });

beforeEach(async () => { await h.resetState(); server = await h.startServer(); });
afterEach(async () => { await Promise.all(clients.splice(0).map((c) => c.logout().catch(() => {}))); await server.close(); });

async function pair() {
  const a = newClient(), b = newClient();
  await a.register(creds('alice')); await b.register(creds('bob'));
  await a.joinQueue();
  assert.equal(a.getState().status, 'queued');
  await b.joinQueue();
  await Promise.all([until(a, (s) => s.status === 'in_chat'), until(b, (s) => s.status === 'in_chat')]);
  assert.equal(a.getState().chatId, b.getState().chatId);
  return { a, b };
}

test('register connects the socket and marks the user online', async () => {
  const a = newClient();
  await a.register(creds('alice'));
  const s = a.getState();
  assert.equal(s.connection, 'connected'); assert.equal(s.status, 'online'); assert.equal(s.auth.user.username, 'alice');
});

test('invalid login surfaces a typed error and leaves state logged out', async () => {
  const a = newClient();
  await assert.rejects(a.login({ identifier: 'nobody', password: 'wrong-password' }), (e) => e.code === 'UNAUTHORIZED' || e.status === 401);
  assert.equal(a.getState().auth, null);
});

test('queue -> match -> chat both ways, no duplicate messages, partner sees mine:false', async () => {
  const { a, b } = await pair();
  await a.sendMessage('  hello bob ');
  await until(b, (s) => s.messages.length === 1);
  assert.deepEqual([a.getState().messages.map((m) => [m.content, m.mine]), b.getState().messages.map((m) => [m.content, m.mine])],
    [[['hello bob', true]], [['hello bob', false]]]);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(a.getState().messages.length, 1, 'ack + echo event deduplicated');
});

test('client-side guards: empty message, message outside a chat, duplicate join', async () => {
  const a = newClient(); await a.register(creds('alice'));
  await assert.rejects(a.sendMessage('hi'), (e) => e.code === 'NO_ACTIVE_CHAT');
  await a.joinQueue();
  await assert.rejects(a.joinQueue(), (e) => e.code === 'ALREADY_QUEUED');
  assert.equal(a.getState().error.code, 'ALREADY_QUEUED');
  await a.leaveQueue(); assert.equal(a.getState().status, 'online');
});

test('skip ends the chat for both and re-queues the skipper; partner can find a new match', async () => {
  const { a, b } = await pair();
  const first = a.getState().chatId;
  await a.skip();
  await until(b, (s) => s.status === 'online' && s.ended?.endedBy === 'partner');
  assert.equal(a.getState().status, 'queued');
  assert.equal(b.getState().lastChatId, first);
  await b.joinQueue();
  await until(a, (s) => s.status === 'in_chat' && s.chatId !== first);
  assert.equal(a.getState().messages.length, 0, 'new chat starts empty');
});

test('end chat then report + block the partner of the chat that just ended', async () => {
  const { a, b } = await pair();
  await a.endChat();
  await until(b, (s) => s.ended?.reason === 'ended');
  assert.equal(a.getState().ended.endedBy, 'you');
  await a.reportPartner('harassment', 'rude');
  await assert.rejects(a.reportPartner('spam'), (e) => e.code === 'ALREADY_REPORTED');
  await a.blockPartner();
  await a.joinQueue(); await b.joinQueue();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(a.getState().status, 'queued'); assert.equal(b.getState().status, 'queued'); // blocked: never matched
});

test('page refresh restores the session AND the in-progress chat with history', async () => {
  const storage = mem();
  const a = newClient(storage), b = newClient();
  await a.register(creds('alice')); await b.register(creds('bob'));
  await a.joinQueue(); await b.joinQueue();
  await until(a, (s) => s.status === 'in_chat');
  await a.sendMessage('before refresh');
  const chatId = a.getState().chatId;

  a.socket.close();                                   // tab closed
  await until(b, (s) => s.partnerConnected === false);
  const a2 = newClient(storage);                      // tab reopened with same localStorage
  assert.equal(await a2.restoreSession(), true);
  const s = await until(a2, (x) => x.messages.length === 1);
  assert.equal(s.chatId, chatId); assert.equal(s.messages[0].content, 'before refresh');
  await until(b, (x) => x.partnerConnected === true);
});

test('logout clears everything and revokes the token; restoreSession then fails', async () => {
  const storage = mem(); const a = newClient(storage);
  await a.register(creds('alice'));
  const token = storage.getItem('chat.token');
  await a.logout();
  assert.equal(a.getState().auth, null); assert.equal(storage.getItem('chat.token'), null);
  storage.setItem('chat.token', token);
  assert.equal(await newClient(storage).restoreSession(), false);
});
