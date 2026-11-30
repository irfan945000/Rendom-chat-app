import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatClient } from '../src/index.js';

const mem = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }; };
const down = async () => { throw new TypeError('fetch failed'); };

test('server down: login shows "Cannot reach the server" and flags serverReachable=false', async () => {
  const c = new ChatClient({ baseUrl: 'http://localhost:1', storage: mem(), fetchImpl: down });
  await assert.rejects(c.login({ identifier: 'a', password: 'b' }), (e) => e.code === 'NETWORK_ERROR');
  assert.equal(c.getState().serverReachable, false);
  assert.equal(c.getState().error.message, 'Cannot reach the server');
});

test('server down on startup: banner shown and the saved token is KEPT (not logged out)', async () => {
  const storage = mem({ 'chat.token': 'saved-token' });
  const c = new ChatClient({ baseUrl: 'http://localhost:1', storage, fetchImpl: down });
  assert.equal(await c.restoreSession(), false);
  assert.equal(c.getState().serverReachable, false);
  assert.equal(storage.getItem('chat.token'), 'saved-token');
  clearTimeout(c.retryTimer);
});

test('checkServer flags unreachable, and recovers when the server answers', async () => {
  let up = false;
  const fetchImpl = async () => { if (!up) throw new TypeError('x'); return { json: async () => ({ success: true, data: {} }), headers: new Headers() }; };
  const c = new ChatClient({ baseUrl: 'http://x', storage: mem(), fetchImpl });
  await c.checkServer();
  assert.equal(c.getState().serverReachable, false);
  clearTimeout(c.retryTimer);
  up = true;
  await c.checkServer();
  assert.equal(c.getState().serverReachable, true);
});
