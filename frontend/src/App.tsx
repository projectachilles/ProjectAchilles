import { lazy, Suspense } from 'react';
import { BrowserRouter } from 'react-router-dom';
import { Provider } from 'react-redux';
import { AuthProvider } from './lib/auth';
import { AuthGate } from './components/auth/AuthGate';
import { ThemeProvider } from './hooks/useTheme';
import { AnalyticsAuthProvider } from './hooks/useAnalyticsAuth';
import { ConsoleIdentityProvider } from './hooks/useConsoleIdentity';
import { BuildQueueProvider } from './hooks/useBuildQueue';
import { useAuthenticatedApi } from './hooks/useAuthenticatedApi';
import { store } from './store';
import { ErrorBoundary } from './components/shared/ErrorBoundary';
import AppRouter from './routes/AppRouter';
import { isMarketingMode } from './lib/siteMode';

// Marketing mode: lazy-loaded landing page — no Clerk, no Redux, no Router
const Landing = lazy(() => import('./pages/landing/Landing'));

function AppContent() {
  useAuthenticatedApi(); // Setup JWT interceptor

  return (
    <ThemeProvider defaultTheme="dark">
      <AnalyticsAuthProvider>
        {/* Above the ErrorBoundary: a page's render error must not unmount it and end a build run. */}
        <BuildQueueProvider>
          <ErrorBoundary>
            <BrowserRouter>
              <ConsoleIdentityProvider>
                <AppRouter />
              </ConsoleIdentityProvider>
            </BrowserRouter>
          </ErrorBoundary>
        </BuildQueueProvider>
      </AnalyticsAuthProvider>
    </ThemeProvider>
  );
}

export default function App() {
  if (isMarketingMode) {
    return <Suspense fallback={null}><Landing /></Suspense>;
  }

  // The gate learns the sign-in mode from the backend before anything below
  // it renders; marketing mode above never asks.
  return (
    <AuthGate>
      <AuthProvider>
        <Provider store={store}>
          <AppContent />
        </Provider>
      </AuthProvider>
    </AuthGate>
  );
}
