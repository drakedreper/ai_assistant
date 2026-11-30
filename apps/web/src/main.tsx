import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { apiMode, apiReady } from './api'
import { registerServiceWorker } from './pwa/register'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// The installable app (PWA): its service worker is registered only once the daemon is the backend (see pwa/register.ts).
void apiReady.then(() => registerServiceWorker(apiMode()))
