import { useEffect, useRef, useState } from 'react';
import { backoffDelay } from './indexing.ts';

export interface Selection {
  repository?: string;
  merge?: number;
  /** Selected landed file, kept in the address so a reload or shared link reopens it. */
  path?: string;
}

export type Loadable<T> = { state: 'loading' } | { state: 'error'; message?: string } | { state: 'ready'; value: T };

const statusLabels = { A: 'Added', D: 'Deleted', M: 'Modified', T: 'Type changed' } as const;

function readSelection(): Selection {
  const params = new URLSearchParams(window.location.search);
  const merge = params.get('merge');
  return {
    repository: params.get('repository') ?? undefined,
    merge: merge && /^[1-9]\d*$/.test(merge) ? Number(merge) : undefined,
    path: params.get('path') || undefined,
  };
}

function writeSelection(selection: Selection) {
  const params = new URLSearchParams();
  if (selection.repository) params.set('repository', selection.repository);
  if (selection.merge) params.set('merge', String(selection.merge));
  if (selection.merge && selection.path) params.set('path', selection.path);
  const query = params.toString();
  window.history.pushState(null, '', query ? `?${query}` : window.location.pathname);
}

export function useSelection() {
  const [selection, setSelection] = useState(readSelection);

  useEffect(() => {
    const onPopState = () => setSelection(readSelection());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const select = (next: Selection) => {
    writeSelection(next);
    setSelection(next);
  };
  return [selection, select] as const;
}

export function useLoad<T>(load: ((signal: AbortSignal) => Promise<T>) | undefined, key: string): Loadable<T> | undefined {
  const [result, setResult] = useState<{ key: string; value: Loadable<T> }>();

  useEffect(() => {
    if (!load) return;
    const request = new AbortController();
    setResult({ key, value: { state: 'loading' } });
    load(request.signal)
      .then((value) => setResult({ key, value: { state: 'ready', value } }))
      .catch(() => {
        if (!request.signal.aborted) setResult({ key, value: { state: 'error' } });
      });
    return () => request.abort();
    // `key` identifies the request; `load` is recreated on every render.
  }, [key]);

  if (!load) return undefined;
  return result?.key === key ? result.value : { state: 'loading' };
}

/**
 * Like `useLoad`, but reloads every second while `poll` is set and keeps showing the last result meanwhile. While
 * `keepPolling` accepts the last result it reloads with a growing delay instead; both stop on unmount.
 */
export function usePolled<T>(
  load: ((signal: AbortSignal) => Promise<T>) | undefined,
  key: string,
  poll: boolean,
  version = '',
  keepPolling?: (value: T) => boolean,
): [Loadable<T> | undefined, () => void] {
  const [result, setResult] = useState<{ key: string; value: Loadable<T> }>();
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!load) return;
    const request = new AbortController();
    load(request.signal)
      .then((value) => setResult({ key, value: { state: 'ready', value } }))
      .catch(() => {
        if (request.signal.aborted) return;
        setResult((previous) => (previous?.key === key && previous.value.state === 'ready' ? previous : { key, value: { state: 'error' } }));
      });
    return () => request.abort();
    // `key` identifies the request; `load` is recreated on every render.
  }, [key, tick, version]);

  const waits = useRef(0);
  const waiting = result?.key === key && result.value.state === 'ready' && !!keepPolling?.(result.value.value);
  useEffect(() => {
    if (!poll && !waiting) {
      waits.current = 0;
      return;
    }
    const delay = poll ? 1000 : backoffDelay(waits.current);
    const timer = setTimeout(() => {
      waits.current += 1;
      setTick((value) => value + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [poll, waiting, tick, result]);

  const reload = () => setTick((value) => value + 1);
  if (!load) return [undefined, reload];
  return [result?.key === key ? result.value : { state: 'loading' }, reload];
}
