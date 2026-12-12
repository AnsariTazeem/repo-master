import type { ReactNode } from 'react';
import { mergeView } from '../state-view.ts';
import type { MergeRecord } from '../api.ts';

/** Placeholder bars that hold the layout while content loads. The message is announced to assistive technology. */
export function Skeleton({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <div className="skeleton" role="status" aria-busy="true">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <span key={index} className="skeleton-bar" aria-hidden="true" style={{ width: `${92 - ((index * 17) % 40)}%` }} />
      ))}
    </div>
  );
}

export function ProgressBar({ done, total, label }: { done: number; total: number; label: string }) {
  return (
    <div className="progress">
      <progress max={total || 1} value={done} aria-label={label} />
      <span className="progress-text" role="status">
        {label}: {done} of {total}
      </span>
    </div>
  );
}

export function Notice({
  title,
  children,
  items,
  tone = 'warn',
}: {
  title: string;
  children: ReactNode;
  /** Bullets listed after the text. */
  items?: readonly string[];
  tone?: 'warn' | 'info';
}) {
  return (
    <div className={`notice notice-${tone}`} role="status">
      <strong>{title}</strong>
      <p>{children}</p>
      {items && items.length > 0 && (
        <ul>
          {items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Explains a merge that is still indexing, unavailable, or only partly covered. */
export function MergeBanner({ merge }: { merge: Pick<MergeRecord, 'number' | 'status' | 'reason' | 'label'> }) {
  const view = mergeView(merge);
  if (view.kind === 'indexing') {
    return (
      <Notice title={`PR #${merge.number} is being indexed`} tone="info">
        {view.stage}. This page updates when indexing finishes.
      </Notice>
    );
  }
  if (view.kind === 'unavailable') return <Notice title={`PR #${merge.number} is unavailable`}>{view.reason}</Notice>;
  if (view.kind === 'partial') return <Notice title="Partial coverage">Missing: {view.missing}</Notice>;
  return null;
}

/** A failed request with a button that tries it again. */
export function RetryNotice({ title, children, onRetry }: { title: string; children: ReactNode; onRetry?: () => void }) {
  return (
    <div className="unavailable" role="status">
      <strong>{title}</strong>
      <p>{children}</p>
      {onRetry && (
        <button type="button" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}
