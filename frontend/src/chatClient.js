import { io } from 'socket.io-client';
import { ApiClient, ApiError } from './api.js';

const HEARTBEAT_MS = 15000; // must stay below the backend PRESENCE_TTL_SECONDS (45s)

const memoryStorage = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
};

export const initialState = {
  auth: null, // { user: {id, username}, token }
  serverReachable: true, // false => show a "Cannot reach the server" banner
  connection: 'disconnected', // disconnected | connecting | connected
  status: 'offline', // offline | online | queued | in_chat   (mirrors backend presence)
  chatId: null, // active chat
  lastChatId: null, // most recent chat; still valid for block/report after it ends
  messages: [], // [{ id, chatId, mine, content, createdAt }]
  partnerConnected: true,
  ended: null, // { chatId, reason, endedBy: 'you'|'partner'|'system' } after a chat ends
  error: null, // last error shown to the user: { code, message }
};

/**
 * Framework-agnostic store holding ALL client-side business logic for the chat backend.
 * UI code only calls methods and renders `getState()`; subscribe() notifies on every change.
 */
export class ChatClient {
  constructor({
    baseUrl = 'http://localhost:3000',
    storage = globalThis.localStorage ?? memoryStorage(),
    fetchImpl,
    socketFactory = (url, opts) => io(url, opts),
  } = {}) {
    this.baseUrl = baseUrl;
    this.storage = storage;
    this.socketFactory = socketFactory;
    this.api = new ApiClient({ baseUrl, fetchImpl, getToken: () => this.state.auth?.token, onReachable: (ok) => this.#setReachable(ok) });
    this.state = { ...initialState };
    this.listeners = new Set();
    this.socket = null;
    this.heartbeat = null;
    this.subscribe = this.subscribe.bind(this);
    this.getState = this.getState.bind(this);
  }

  // ---- store plumbing (compatible with React's useSyncExternalStore) ----
  getState() { return this.state; }
  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  #set(patch) {
    this.state = { ...this.state, ...patch }; // new object each time => cheap change detection
    this.listeners.forEach((fn) => fn(this.state));
  }
  #setReachable(ok) {
    if (this.state.serverReachable !== ok) this.#set({ serverReachable: ok });
  }

  /**
   * Call on app start. Pings the server; while it is down, retries every 5s and, once it is back,
   * restores a saved session automatically.
   */
  async checkServer() {
    clearTimeout(this.retryTimer);
    try {
      await this.api.request('/health');
      if (!this.state.auth && this.storage.getItem('chat.token')) await this.restoreSession();
    } catch (err) {
      if (err.code === 'NETWORK_ERROR') {
        this.retryTimer = setTimeout(() => this.checkServer(), 5000);
        this.retryTimer.unref?.();
      }
    }
  }

  clearError() { this.#set({ error: null }); }

  /** Run an action; surface failures in state.error AND rethrow so callers can react. */
  async #run(fn) {
    try {
      return await fn();
    } catch (err) {
      if (err.code === 'UNAUTHORIZED' && this.state.auth) await this.#localLogout(); // expired/revoked session
      else if (err.code === 'UNAUTHORIZED') this.#set({ error: { code: err.code, message: err.message } }); // e.g. bad password
      else this.#set({ error: { code: err.code ?? 'ERROR', message: err.message } });
      throw err;
    }
  }

  // ---- authentication ----
  async register({ username, email, password }) {
    return this.#run(async () => this.#startSession(await this.api.register({ username, email, password })));
  }

  async login({ identifier, password }) {
    return this.#run(async () => this.#startSession(await this.api.login({ identifier, password })));
  }

  /** Call on app start: resumes a saved session (and an in-progress chat, if any). */
  async restoreSession() {
    const token = this.storage.getItem('chat.token');
    if (!token) return false;
    this.#set({ auth: { user: null, token } });
    try {
      const me = await this.api.me();
      await this.#startSession({ token, user: { id: me.id, username: me.username } });
      return true;
    } catch (err) {
      if (err.code === 'UNAUTHORIZED') {
        await this.#localLogout(); // token expired or revoked
      } else {
        // Server down / transient problem: keep the saved token, show the banner and retry.
        this.#teardownSocket();
        this.#set({ ...initialState, serverReachable: false });
        this.checkServer();
      }
      return false;
    }
  }

  async logout() {
    try { await this.api.logout(); } catch { /* token may already be invalid; clean up locally anyway */ }
    await this.#localLogout();
  }

  async #startSession({ user, token }) {
    this.storage.setItem('chat.token', token);
    this.#set({ ...initialState, auth: { user, token } });
    await this.#connectSocket(token);
    return user;
  }

  async #localLogout() {
    this.#teardownSocket();
    this.storage.removeItem('chat.token');
    this.#set({ ...initialState });
  }

  // ---- realtime connection ----
  #connectSocket(token) {
    this.#teardownSocket();
    this.#set({ connection: 'connecting' });
    const socket = this.socketFactory(this.baseUrl, { auth: { token }, transports: ['websocket'] });
    this.socket = socket;

    // Resolves once the server confirms we are online; rejects if the token is refused.
    const ready = new Promise((resolve, reject) => {
      socket.once('connected', resolve);
      socket.once('connect_error', reject);
    });

    socket.on('connected', ({ status, chatId }) => { this.#setReachable(true); this.#onConnected(status, chatId); });
    socket.on('matched', ({ chatId }) => this.#set({ status: 'in_chat', chatId, lastChatId: chatId, messages: [], ended: null, partnerConnected: true, error: null }));
    socket.on('chat:message', (m) => this.#onMessage(m));
    socket.on('chat:ended', (e) => this.#onEnded(e));
    socket.on('queue:status', ({ status }) => this.#set({ status }));
    socket.on('partner:disconnected', () => this.#set({ partnerConnected: false }));
    socket.on('partner:reconnected', () => this.#set({ partnerConnected: true }));
    socket.on('disconnect', () => {
      clearInterval(this.heartbeat);
      // The server drops us on logout / token revoke; socket.io auto-reconnects on transient errors.
      this.#set({ connection: 'disconnected' });
    });
    socket.on('connect_error', (err) => {
      if (/token|authentication|revoked/i.test(err.message)) this.#localLogout();
      else this.#setReachable(false); // server unreachable; socket.io keeps retrying and `connected` flips this back
    });

    this.heartbeat = setInterval(() => socket.connected && socket.emit('presence:heartbeat', null, () => {}), HEARTBEAT_MS);
    this.heartbeat.unref?.();
    return ready.catch((err) => { throw new ApiError({ code: 'UNAUTHORIZED', message: err.message, status: 401 }); });
  }

  #teardownSocket() {
    clearInterval(this.heartbeat);
    this.socket?.removeAllListeners();
    this.socket?.close();
    this.socket = null;
  }

  async #onConnected(status, chatId) {
    this.#set({ connection: 'connected', status });
    if (chatId) {
      // Reconnect / page refresh while in a chat: restore it from the server.
      this.#set({ chatId, lastChatId: chatId, ended: null });
      try {
        this.#set({ messages: await this.api.messages(chatId, { limit: 100 }) });
      } catch { /* history is best-effort; live events still work */ }
    } else if (this.state.chatId) {
      // The chat ended while we were away.
      this.#set({ chatId: null, status });
    }
  }

  #onMessage(m) {
    if (m.chatId !== this.state.chatId) return;
    if (this.state.messages.some((x) => x.id === m.id)) return; // ack + echo event => dedupe
    this.#set({ messages: [...this.state.messages, m] });
  }

  #onEnded({ chatId, reason, endedBy }) {
    if (chatId !== this.state.chatId) return;
    this.#set({ status: 'online', chatId: null, lastChatId: chatId, ended: { chatId, reason, endedBy }, partnerConnected: true });
  }

  /** Emit with ack, resolving to `data` or rejecting with ApiError (same envelope as REST). */
  #emit(event, payload) {
    return new Promise((resolve, reject) => {
      if (!this.socket?.connected) return reject(new ApiError({ code: 'NOT_CONNECTED', message: 'Not connected to the server' }));
      this.socket.timeout(8000).emit(event, payload, (err, res) => {
        if (err) return reject(new ApiError({ code: 'TIMEOUT', message: 'Server did not respond' }));
        res.success ? resolve(res.data) : reject(new ApiError(res.error));
      });
    });
  }

  // ---- matchmaking ----
  async joinQueue() {
    return this.#run(async () => {
      const r = await this.#emit('queue:join');
      if (r.status === 'queued') this.#set({ status: 'queued', ended: null, error: null });
      return r; // 'matched' state is applied by the `matched` event
    });
  }

  async leaveQueue() {
    return this.#run(async () => {
      const r = await this.#emit('queue:leave');
      this.#set({ status: 'online' });
      return r;
    });
  }

  // ---- chat ----
  async sendMessage(content) {
    const { chatId } = this.state;
    const text = String(content ?? '').trim();
    if (!chatId) throw new ApiError({ code: 'NO_ACTIVE_CHAT', message: 'You are not in a chat' });
    if (!text) throw new ApiError({ code: 'VALIDATION_ERROR', message: 'Message cannot be empty' });
    return this.#run(async () => {
      const m = await this.#emit('chat:message', { chatId, content: text });
      this.#onMessage(m);
      return m;
    });
  }

  async endChat() {
    const { chatId } = this.state;
    if (!chatId) return null;
    return this.#run(() => this.#emit('chat:end', { chatId })); // state updated by chat:ended event
  }

  /** Skip the current partner; by default immediately search for a new one. */
  async skip({ requeue = true } = {}) {
    const { chatId } = this.state;
    if (!chatId) return requeue ? this.joinQueue() : null;
    return this.#run(async () => {
      const r = await this.#emit('chat:skip', { chatId, requeue });
      if (r.queue?.status === 'queued') this.#set({ status: 'queued' });
      return r;
    });
  }

  // ---- safety (work for the active chat or the one that just ended) ----
  #targetChat() {
    const id = this.state.chatId ?? this.state.lastChatId;
    if (!id) throw new ApiError({ code: 'NO_ACTIVE_CHAT', message: 'No chat to act on' });
    return id;
  }
  blockPartner() { return this.#run(() => this.api.block(this.#targetChat())); }
  unblockPartner() { return this.#run(() => this.api.unblock(this.#targetChat())); }
  reportPartner(reason, details) { return this.#run(() => this.api.report(this.#targetChat(), reason, details)); }

  /** Older messages (for infinite scroll). */
  async loadOlder(limit = 50) {
    const chatId = this.state.chatId ?? this.state.lastChatId;
    const first = this.state.messages[0];
    if (!chatId || !first) return [];
    const older = await this.#run(() => this.api.messages(chatId, { before: first.id, limit }));
    this.#set({ messages: [...older, ...this.state.messages] });
    return older;
  }
}
