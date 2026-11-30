import { useEffect, useRef, useState } from 'react';
import { useChat } from '../react.js';

const REPORT_REASONS = [
  ['harassment', 'Harassment'], ['spam', 'Spam'], ['inappropriate_content', 'Inappropriate content'],
  ['hate_speech', 'Hate speech'], ['underage', 'Underage user'], ['other', 'Other'],
];

const ENDED_TEXT = {
  ended: (by) => (by === 'you' ? 'You ended the chat.' : 'Your partner ended the chat.'),
  skipped: (by) => (by === 'you' ? 'You skipped this chat.' : 'Your partner skipped you.'),
  blocked: (by) => (by === 'you' ? 'You blocked this user.' : 'Your partner left the chat.'),
  disconnected: () => 'Your partner disconnected.',
  logout: () => 'Your partner left the chat.',
};

export default function App() {
  const { state, client } = useChat();
  const [booting, setBooting] = useState(true);
  useEffect(() => { const t = setTimeout(() => setBooting(false), 600); return () => clearTimeout(t); }, []);

  let screen;
  if (!state.auth) screen = booting ? <p className="muted center">Loading…</p> : <AuthScreen />;
  else if (state.status === 'queued') screen = <SearchingScreen />;
  else if (state.status === 'in_chat') screen = <ChatScreen />;
  else screen = <LobbyScreen />;

  return (
    <div className="app">
      <header>
        <h1>Random Chat</h1>
        {state.auth && (
          <div className="user">
            <span className={`dot ${state.connection}`} title={state.connection} />
            {state.auth.user?.username}
            <button className="link" onClick={() => client.logout()}>Log out</button>
          </div>
        )}
      </header>
      <main>
        {!state.serverReachable && (
          <div className="error offline" role="alert">
            Cannot reach the server. Retrying…
          </div>
        )}
        {state.error && (
          <div className="error" role="alert" onClick={() => client.clearError()}>
            {state.error.message}
            <span> ✕</span>
          </div>
        )}
        {screen}
      </main>
    </div>
  );
}

function AuthScreen() {
  const { state, client } = useChat();
  const [mode, setMode] = useState('login');
  const [f, setF] = useState({ username: '', email: '', password: '' });
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  async function submit(e) {
    e.preventDefault();
    setBusy(true); setFieldErrors({});
    try {
      if (mode === 'login') await client.login({ identifier: f.username, password: f.password });
      else await client.register(f);
    } catch (err) {
      if (err.code === 'VALIDATION_ERROR') {
        setFieldErrors(Object.fromEntries((err.details ?? []).map((d) => [d.field, d.message])));
      }
    } finally { setBusy(false); }
  }

  return (
    <form className="card" onSubmit={submit}>
      <h2>{mode === 'login' ? 'Welcome back' : 'Create account'}</h2>
      <label>{mode === 'login' ? 'Username or email' : 'Username'}
        <input value={f.username} onChange={set('username')} autoComplete="username" required />
        {fieldErrors.username && <small className="field-error">{fieldErrors.username}</small>}
      </label>
      {mode === 'register' && (
        <label>Email
          <input type="email" value={f.email} onChange={set('email')} autoComplete="email" required />
          {fieldErrors.email && <small className="field-error">{fieldErrors.email}</small>}
        </label>
      )}
      <label>Password
        <input type="password" value={f.password} onChange={set('password')} minLength={mode === 'register' ? 8 : 1}
          autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required />
        {fieldErrors.password && <small className="field-error">{fieldErrors.password}</small>}
      </label>
      <button className="primary" disabled={busy || !state.serverReachable}>{busy ? 'Please wait…' : mode === 'login' ? 'Log in' : 'Sign up'}</button>
      <button type="button" className="link" onClick={() => { client.clearError(); setMode(mode === 'login' ? 'register' : 'login'); }}>
        {mode === 'login' ? 'Need an account? Sign up' : 'Have an account? Log in'}
      </button>
    </form>
  );
}

function LobbyScreen() {
  const { state, client } = useChat();
  const [report, setReport] = useState(false);
  const { ended, connection, lastChatId } = state;
  const catchJoin = () => client.joinQueue().catch(() => {});

  return (
    <div className="card center">
      {ended ? (
        <>
          <h2>Chat ended</h2>
          <p className="muted">{(ENDED_TEXT[ended.reason] ?? ENDED_TEXT.ended)(ended.endedBy)}</p>
          {lastChatId && (
            <div className="row">
              <button onClick={() => setReport(true)}>Report</button>
              <button onClick={() => client.blockPartner().catch(() => {})}>Block</button>
            </div>
          )}
        </>
      ) : (
        <>
          <h2>Ready to chat?</h2>
          <p className="muted">You will be matched with a random stranger. Be kind.</p>
        </>
      )}
      <button className="primary big" disabled={connection !== 'connected'} onClick={catchJoin}>
        {connection !== 'connected' ? 'Connecting…' : ended ? 'Find someone new' : 'Start chatting'}
      </button>
      {report && <ReportDialog onClose={() => setReport(false)} />}
    </div>
  );
}

function SearchingScreen() {
  const { client } = useChat();
  return (
    <div className="card center">
      <div className="spinner" />
      <h2>Looking for a partner…</h2>
      <p className="muted">Stay on this page. You'll be connected as soon as someone is available.</p>
      <button onClick={() => client.leaveQueue().catch(() => {})}>Cancel</button>
    </div>
  );
}

function ChatScreen() {
  const { state, client } = useChat();
  const [text, setText] = useState('');
  const [menu, setMenu] = useState(false);
  const [report, setReport] = useState(false);
  const bottom = useRef(null);
  useEffect(() => { bottom.current?.scrollIntoView({ block: 'end' }); }, [state.messages.length]);

  async function send(e) {
    e.preventDefault();
    const content = text.trim();
    if (!content) return;
    setText('');
    try { await client.sendMessage(content); } catch { setText(content); } // keep the draft if it failed
  }

  return (
    <div className="chat">
      <div className="chat-bar">
        <span>{state.partnerConnected ? 'Stranger' : 'Stranger (reconnecting…)'}</span>
        <div className="row">
          <button onClick={() => client.skip().catch(() => {})}>Skip</button>
          <button onClick={() => client.endChat().catch(() => {})}>End</button>
          <div className="menu-wrap">
            <button onClick={() => setMenu(!menu)} aria-label="More">⋯</button>
            {menu && (
              <div className="menu" onMouseLeave={() => setMenu(false)}>
                <button onClick={() => { setMenu(false); setReport(true); }}>Report</button>
                <button onClick={() => { setMenu(false); client.blockPartner().catch(() => {}); }}>Block &amp; end</button>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="messages">
        {state.messages.length === 0 && <p className="muted center">You're connected! Say hi 👋</p>}
        {state.messages.map((m) => (
          <div key={m.id} className={`bubble ${m.mine ? 'mine' : 'theirs'}`}>
            {m.content /* rendered as text, never HTML */}
            <time>{new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
          </div>
        ))}
        <div ref={bottom} />
      </div>

      <form className="composer" onSubmit={send}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Type a message…" maxLength={2000} autoFocus />
        <button className="primary" disabled={!text.trim()}>Send</button>
      </form>
      {report && <ReportDialog onClose={() => setReport(false)} />}
    </div>
  );
}

function ReportDialog({ onClose }) {
  const { client } = useChat();
  const [reason, setReason] = useState('harassment');
  const [details, setDetails] = useState('');
  const [done, setDone] = useState(false);
  const [err, setErr] = useState('');

  async function submit(e) {
    e.preventDefault();
    try { await client.reportPartner(reason, details.trim() || undefined); setDone(true); }
    catch (er) { setErr(er.code === 'ALREADY_REPORTED' ? 'You already reported this chat.' : er.message); }
  }

  return (
    <div className="backdrop" onClick={onClose}>
      <form className="card dialog" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        {done ? (
          <>
            <h2>Thanks</h2>
            <p className="muted">Your report was submitted anonymously.</p>
            <button className="primary" type="button" onClick={onClose}>Close</button>
          </>
        ) : (
          <>
            <h2>Report this user</h2>
            <label>Reason
              <select value={reason} onChange={(e) => setReason(e.target.value)}>
                {REPORT_REASONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </label>
            <label>Details (optional)
              <textarea value={details} onChange={(e) => setDetails(e.target.value)} maxLength={1000} rows={3} />
            </label>
            {err && <small className="field-error">{err}</small>}
            <div className="row">
              <button type="button" onClick={onClose}>Cancel</button>
              <button className="primary">Submit report</button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}
