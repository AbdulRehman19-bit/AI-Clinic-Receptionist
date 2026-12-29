import { StrictMode, lazy, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/schibsted-grotesk'
import './styles.css'
import { CallPage } from './CallPage.tsx'

const Staff = lazy(() => import('./staff/Staff.tsx'))
const LinkPage = lazy(() => import('./LinkPage.tsx'))
const path = location.pathname

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Suspense fallback={null}>
      {path.startsWith('/staff') ? <Staff /> : path.startsWith('/a/') ? <LinkPage token={path.slice(3)} /> : <CallPage />}
    </Suspense>
  </StrictMode>,
)
