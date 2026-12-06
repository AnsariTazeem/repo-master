import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

function Workspace() {
  const [status, setStatus] = useState('Connecting to the API…');

  useEffect(() => {
    const request = new AbortController();
    fetch('/api/health', { signal: request.signal })
      .then(async (response) => {
        if (!response.ok || (await response.json()).status !== 'ok') {
          throw new Error('API health check failed');
        }
        setStatus('API connected');
      })
      .catch(() => {
        if (!request.signal.aborted) setStatus('API unavailable');
      });

    return () => request.abort();
  }, []);

  return (
    <>
      <header>Repo Master</header>
      <main>
        <h1>Repository workspace</h1>
        <p role="status">{status}</p>
      </main>
    </>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Workspace root is missing');
createRoot(root).render(<Workspace />);
