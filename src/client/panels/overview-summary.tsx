import { useState } from 'react';
import { readSummary, regenerateSummary, type RepositorySummary, type SummaryResult } from '../api.ts';
import { useLoad } from '../hooks.ts';
import { Skeleton } from './states.tsx';

export const summaryCaption = 'Summary generated from the merged changes';

function SummaryBody({
  result,
  regenerating,
  onRegenerate,
  onSelectPath,
}: {
  result: Extract<SummaryResult, { state: 'ready' }>;
  regenerating: boolean;
  onRegenerate: () => void;
  onSelectPath: (path: string) => void;
}) {
  const { summary } = result;
  return (
    <section className="summary" aria-label="Pull request summary" aria-busy={regenerating}>
      <p className="summary-text">{summary.summary}</p>
      <ul className="summary-facts">
        {summary.facts.map((fact) => (
          <li key={fact.title} className="summary-fact">
            <strong>{fact.title}</strong>
            <span>{fact.line}</span>
            <span className="summary-paths">
              {fact.paths.map((path) => (
                <button key={path} type="button" className="path-button" onClick={() => onSelectPath(path)}>
                  <code>{path}</code>
                </button>
              ))}
            </span>
          </li>
        ))}
      </ul>
      <div className="summary-risk" data-risk={summary.risk.level}>
        <strong>Risk: {summary.risk.level}</strong>
        <ul>
          {summary.risk.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      </div>
      {summary.downstream.length > 0 && (
        <div className="summary-downstream">
          <strong>Downstream calls to check</strong>
          <ul>
            {summary.downstream.map((call) => (
              <li key={call}>{call}</li>
            ))}
          </ul>
        </div>
      )}
      <p className="summary-caption">
        {summaryCaption} ·{' '}
        <button type="button" className="summary-regenerate" disabled={regenerating} onClick={onRegenerate}>
          {regenerating ? 'Regenerating…' : 'Regenerate'}
        </button>
      </p>
    </section>
  );
}

/** The written summary above the computed overview. It shows a skeleton while it is written and nothing when it is unavailable. */
export function OverviewSummary({
  repository,
  merge,
  onSelectPath,
}: {
  repository: RepositorySummary;
  merge: number;
  onSelectPath: (path: string) => void;
}) {
  const loaded = useLoad((signal) => readSummary(repository, merge, signal), `summary:${repository.id}:${merge}`);
  const [again, setAgain] = useState<{ key: string; state: 'running' | 'done'; result?: SummaryResult }>();
  const key = `${repository.id}:${merge}`;
  const regeneration = again?.key === key ? again : undefined;

  const regenerate = () => {
    setAgain({ key, state: 'running' });
    regenerateSummary(repository, merge, new AbortController().signal)
      .then((result) => setAgain({ key, state: 'done', result }))
      .catch(() => setAgain({ key, state: 'done' }));
  };

  if (!loaded || loaded.state === 'loading') return <Skeleton label="Writing the summary…" rows={4} />;
  if (loaded.state === 'error') return null;
  const current = regeneration?.result ?? loaded.value;
  if (current.state === 'fallback') {
    // A failed regeneration keeps the earlier summary and says why a new one was not written.
    const kept = loaded.value.state === 'ready' ? loaded.value : undefined;
    const notice = current.reason === 'unavailable' ? undefined : current.message;
    return (
      <>
        {kept && <SummaryBody result={kept} regenerating={false} onRegenerate={regenerate} onSelectPath={onSelectPath} />}
        {notice && (
          <p className="summary-caption" role="status">
            {notice}
          </p>
        )}
      </>
    );
  }
  return <SummaryBody result={current} regenerating={regeneration?.state === 'running'} onRegenerate={regenerate} onSelectPath={onSelectPath} />;
}
