import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { BrandMark } from './Layout';

export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="boot-screen">
        <BrandMark large />
        <div className="boot-word">IncidentDeck</div>
        <div className="boot-progress" aria-label="Restoring session" />
        <span>Verifying session…</span>
      </div>
    );
  }
  if (!user) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }
  return <>{children}</>;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('UI error boundary', error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="boot-screen">
          <div className="fatal-panel">
            <h1>The interface hit an unexpected error</h1>
            <p>
              The API is unaffected. Reload the page to restore the interface. If the problem persists,
              check the server logs and clear the browser cache.
            </p>
            <button type="button" className="button button-primary" onClick={() => window.location.reload()}>
              Reload interface
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
