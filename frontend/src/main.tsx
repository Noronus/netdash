import React from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import App from './App'
import { start } from './api'
import { initCrt } from './components/theme-crt'

initCrt()
start()
createRoot(document.getElementById('root')!).render(<App />)
