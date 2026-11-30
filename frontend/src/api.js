/** Error thrown for every failed backend call. `code` matches the backend error codes. */
export class ApiError extends Error {
  constructor({ code, message, details, status }) {
    super(message);
    this.name = 'ApiError';
    this.code = code; // e.g. ALREADY_QUEUED, CHAT_ENDED, RATE_LIMITED, UNAUTHORIZED, VALIDATION_ERROR
    this.details = details;
    this.status = status;
  }
}

/** Thin REST client. The token is supplied lazily so it always uses the latest one. */
export class ApiClient {
  constructor({ baseUrl, getToken, fetchImpl, onReachable }) {
    this.onReachable = onReachable;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.getToken = getToken;
    this.fetch = fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  async request(path, { method = 'GET', body, query } = {}) {
    const qs = query ? `?${new URLSearchParams(query)}` : '';
    const token = this.getToken?.();
    let res;
    try {
      res = await this.fetch(`${this.baseUrl}/api${path}${qs}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      this.onReachable?.(false);
      throw new ApiError({ code: 'NETWORK_ERROR', message: 'Cannot reach the server', status: 0 });
    }
    this.onReachable?.(true); // any HTTP response means the server is up
    let json;
    try {
      json = await res.json();
    } catch {
      throw new ApiError({ code: 'BAD_RESPONSE', message: 'Unexpected server response', status: res.status });
    }
    if (!json.success) {
      const retryAfter = res.headers?.get?.('retry-after');
      throw new ApiError({
        ...json.error,
        details: retryAfter ? { ...json.error.details, retryAfter: Number(retryAfter) } : json.error.details,
        status: res.status,
      });
    }
    return json.data;
  }

  register = (b) => this.request('/auth/register', { method: 'POST', body: b });
  login = (b) => this.request('/auth/login', { method: 'POST', body: b });
  logout = () => this.request('/auth/logout', { method: 'POST' });
  me = () => this.request('/me');
  currentChat = () => this.request('/chats/current');
  messages = (chatId, query) => this.request(`/chats/${chatId}/messages`, { query });
  block = (chatId) => this.request(`/chats/${chatId}/block`, { method: 'POST' });
  unblock = (chatId) => this.request(`/chats/${chatId}/block`, { method: 'DELETE' });
  report = (chatId, reason, details) => this.request(`/chats/${chatId}/report`, { method: 'POST', body: { reason, details } });
}
