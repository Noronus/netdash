import React from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import './theme-kontur.css'
import App from './App'
import { start } from './api'
import { applyAppearance } from './theme'
import { startPixelSnap } from './pixelSnap'

applyAppearance()
startPixelSnap()

// `npm run dev` with ?mock in the URL fakes the API (src/dev/mock.ts); production builds drop this branch entirely
const boot = import.meta.env.DEV && new URLSearchParams(location.search).has('mock') ? import('./dev/mock').then((m) => m.install()) : Promise.resolve()
boot.then(() => {
  start()
  createRoot(document.getElementById('root')!).render(<App />)
})
