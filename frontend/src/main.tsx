import './index.css'
import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { useTranslation } from 'react-i18next'
import { LoginPage } from './components/pages/LoginPage'
import { IndeterminateSpinner } from './components/ui/IndeterminateSpinner'
import { useAuthSession } from './hooks/useAuthSession'
import { clearBrowserFileQueryCache } from './services/fileQueryCache'
import './i18n'

const Workspace = lazy(() => import('./App'))

function Session() {
  const { t } = useTranslation()
  const session = useAuthSession(clearBrowserFileQueryCache)
  const loading = <div className="min-h-screen flex items-center justify-center bg-background">
    <IndeterminateSpinner label={t('auth.signingIn')} size="lg" />
  </div>

  if (session.phase === 'checking') return loading
  if (session.phase !== 'authenticated') {
    return <LoginPage onLogin={session.login} onSetup={session.setup} setupRequired={session.setupRequired}
      onRetryStatus={session.phase === 'unavailable' ? session.retry : undefined}
      telegramPinRequired={session.telegramPinRequired} />
  }
  return <Suspense fallback={loading}>
    <Workspace signOut={session.signOut} markUnauthenticated={session.markUnauthenticated} />
  </Suspense>
}

createRoot(document.getElementById('root')!).render(<StrictMode><Session /></StrictMode>)
