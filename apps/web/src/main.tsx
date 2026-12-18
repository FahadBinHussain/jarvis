import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';
import './tailwind.css';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

class RootErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  override componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('RootErrorBoundary caught error:', error, errorInfo);
  }

  override render() {
    if (this.state.hasError) {
      return (
        <div style={{ padding: '24px', fontFamily: 'monospace', color: '#f87171', background: '#09090b', minHeight: '100vh' }}>
          <h2 style={{ fontSize: '18px', color: '#ef4444', margin: '0 0 12px' }}>WOPR Render Failure</h2>
          <p style={{ color: '#e4e4e7', fontSize: '13px', margin: '0 0 16px' }}>{this.state.error?.message}</p>
          <pre style={{ background: '#18181b', padding: '12px', borderRadius: '6px', overflow: 'auto', fontSize: '12px', color: '#a1a1aa' }}>
            {this.state.error?.stack}
          </pre>
          <button
            onClick={() => {
              window.location.reload();
            }}
            style={{ marginTop: '16px', padding: '8px 16px', background: '#27272a', border: '1px solid #3f3f46', color: '#fafafa', borderRadius: '6px', cursor: 'pointer' }}
          >
            Reload page
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const container = document.getElementById('root');
if (!container) {
  throw new Error('#root is missing from index.html -- the shell has nowhere to mount');
}

createRoot(container).render(
  <StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </StrictMode>,
);
