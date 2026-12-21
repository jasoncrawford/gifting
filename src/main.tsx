import { QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { RouterProvider } from 'react-router-dom'
import { loadDrafts } from './lib/drafts'
import { queryClient } from './lib/queryClient'
import { router } from './router'
import './styles/tokens.css'
import './styles/base.css'

// Drafts kept from before are read first, so each form can start from its own.
void loadDrafts().then(() =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  ),
)
