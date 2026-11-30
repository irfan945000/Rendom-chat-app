# Frontend client logic

Framework-agnostic client for the random-chat backend. UI code only calls methods and renders state.

- `src/api.js` – REST client (`ApiClient`, typed `ApiError` with backend `code`s)
- `src/chatClient.js` – `ChatClient` store: auth, session restore, socket lifecycle + heartbeat, matchmaking, messages, skip/end, block/report
- `src/react.js` – optional `ChatProvider` / `useChat()` (needs `react`)

```bash
npm install
npm test      # drives two real clients against the real backend stack (in-memory PG/Redis)
```

Backend `.env` must list your frontend origin: `CORS_ORIGINS=http://localhost:5173`.

## React

```jsx
import { ChatProvider, useChat } from './src/react.js';

<ChatProvider baseUrl={import.meta.env.VITE_API_URL}><App /></ChatProvider>

function App() {
  const { state, client } = useChat();
  if (!state.auth) return <button onClick={() => client.login({ identifier: 'alice', password: '...' })}>Login</button>;
  if (state.status === 'online') return <button onClick={() => client.joinQueue()}>Find partner</button>;
  if (state.status === 'queued') return <button onClick={() => client.leaveQueue()}>Searching… (cancel)</button>;
  return (
    <>
      {!state.partnerConnected && <p>Partner reconnecting…</p>}
      {state.messages.map((m) => <p key={m.id} style={{ textAlign: m.mine ? 'right' : 'left' }}>{m.content}</p>)}
      <button onClick={() => client.sendMessage('hi')}>Send</button>
      <button onClick={() => client.skip()}>Skip</button>
      <button onClick={() => client.endChat()}>End</button>
    </>
  );
}
```

## Plain JS / Vue / Svelte

```js
const chat = new ChatClient({ baseUrl: 'http://localhost:3000' });
chat.subscribe((state) => render(state));
await chat.restoreSession();
```

## State

`status`: `offline | online | queued | in_chat` · `chatId` (active) · `lastChatId` (usable for block/report after the chat ends)
· `messages` · `partnerConnected` · `ended: {reason, endedBy}` · `error: {code, message}` · `connection`.

Render message `content` as text, never HTML.
