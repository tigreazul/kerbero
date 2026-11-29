import { QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { queryClient } from './lib/qc'
import { applyDiffColors, applyTheme, storedDiffColors, storedTheme } from './lib/theme'
import './index.css'

applyTheme(storedTheme())
applyDiffColors(storedDiffColors())

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>
)
