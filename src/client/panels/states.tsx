import type { ReactNode } from 'react';
import { mergeView } from '../state-view.ts';
import type { MergeRecord } from '../api.ts';
import type { MergeSelectionStatus } from '../use-selected-merge.ts';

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

/** Status shared by the report tabs while resolving a selected PR. */
export function MergeSelectionNotice({ status, onRetry }: { status: MergeSelectionStatus; onRetry: () => void }) {
  const { kind, number } = status;
  if (kind === 'request-failed') {
    return <div className="unavailable" role="alert">Couldn’t load PR #{number}. <button type="button" onClick={onRetry}>Try again</button></div>;
  }
  if (kind === 'opening') return <p role="status">Opening PR #{number}…</p>;
  if (kind === 'not-recorded') return <p role="status">PR #{number} is not a recorded merge for this repository.</p>;
  if (kind === 'preparing') return <p role="status">Preparing the comparison for PR #{number}. This report updates automatically.</p>;
  return <p role="status">The comparison for PR #{number} is unavailable. {status.kind === 'unavailable' && status.reason}</p>;
}
