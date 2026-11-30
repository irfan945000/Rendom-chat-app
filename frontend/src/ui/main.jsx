import React from 'react';
import { createRoot } from 'react-dom/client';
import { ChatProvider } from '../react.js';
import App from './App.jsx';
import './styles.css';

createRoot(document.getElementById('root')).render(
  <ChatProvider baseUrl={import.meta.env.VITE_API_URL ?? 'http://localhost:3000'}>
    <App />
  </ChatProvider>
);
