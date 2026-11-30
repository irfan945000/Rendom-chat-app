// Optional React bindings. Requires `react` (not needed by the rest of the package).
import { createContext, createElement, useContext, useEffect, useMemo, useSyncExternalStore } from 'react';
import { ChatClient } from './chatClient.js';

const Ctx = createContext(null);

/** <ChatProvider baseUrl="http://localhost:3000"> ... </ChatProvider>  – restores a saved session on mount. */
export function ChatProvider({ baseUrl, children }) {
  const client = useMemo(() => new ChatClient({ baseUrl }), [baseUrl]);
  useEffect(() => { client.restoreSession().finally(() => client.checkServer()); }, [client]);
  return createElement(Ctx.Provider, { value: client }, children);
}

/** const { state, client } = useChat();  render from `state`, call `client.joinQueue()` etc. */
export function useChat() {
  const client = useContext(Ctx);
  if (!client) throw new Error('useChat must be used inside <ChatProvider>');
  const state = useSyncExternalStore(client.subscribe, client.getState, client.getState);
  return { state, client };
}
