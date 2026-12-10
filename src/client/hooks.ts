import { useEffect, useRef, useState } from 'react';
import { backoffDelay } from './indexing.ts';

export type Loadable<T> = { state: 'loading' } | { state: 'error'; message?: string; retry?: () => void } | { state: 'ready'; value: T };

export function useLoad<T>(load: ((signal: AbortSignal) => Promise<T>) | undefined, key: string): Loadable<T> | undefined {
  const [result, setResult] = useState<{ key: string; value: Loadable<T> }>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!load) return;
    const request = new AbortController();
    setResult({ key, value: { state: 'loading' } });
    load(request.signal)
      .then((value) => setResult({ key, value: { state: 'ready', value } }))
      .catch(() => {
        if (!request.signal.aborted) setResult({ key, value: { state: 'error', retry: () => setAttempt((value) => value + 1) } });
      });
    return () => request.abort();
    // `key` identifies the request; `load` is recreated on every render.
  }, [key, attempt]);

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
        setResult((previous) =>
          previous?.key === key && previous.value.state === 'ready' ? previous : { key, value: { state: 'error', retry: () => setTick((value) => value + 1) } },
        );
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
