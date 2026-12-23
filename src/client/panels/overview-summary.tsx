import { useState } from 'react';
import { regenerateSummary, type RepositorySummary, type SummaryResult } from '../api.ts';
import { loadView, type MergeView } from '../merge-views.ts';
import { Skeleton } from './states.tsx';

export const summaryCaption = 'Summary generated from the merged changes';

function SummaryBody({
  result,
  regenerating,
  submitted,
  onRegenerate,
  onSelectPath,
}: {
  result: Extract<SummaryResult, { state: 'ready' }>;
  regenerating: boolean;
  submitted: boolean;
  onRegenerate: () => void;
  onSelectPath: (path: string) => void;
}) {
  const { summary } = result;
  return (
    <section className="summary" aria-label="Pull request summary" aria-busy={regenerating}>
      <h4 className="report-section-label">Summary</h4>
      <p className="summary-text">{summary.summary}</p>
      {summary.facts.length > 0 && <h4 className="report-section-label">Key changes</h4>}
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
        {submitted ? 'Summary generated from the submitted patch' : summaryCaption} ·{' '}
        <button type="button" className="summary-regenerate" disabled={regenerating} onClick={onRegenerate}>
          {regenerating ? 'Regenerating…' : 'Regenerate'}
        </button>
      </p>
    </section>
  );
}

/**
 * The written summary above the computed overview, as the merge view reports it. A reserved slot holds a skeleton
 * while it is written, so the overview below does not move when it lands; nothing shows when it is unavailable.
 */
export function OverviewSummary({
  repository,
  merge,
  submitted = false,
  summary,
  onSelectPath,
}: {
  repository: RepositorySummary;
  merge: number;
  submitted?: boolean;
  summary: MergeView['summary'] | undefined;
  onSelectPath: (path: string) => void;
}) {
  const [again, setAgain] = useState<{ key: string; state: 'running' | 'done'; result?: SummaryResult }>();
  const key = `${repository.id}:${merge}`;
  const regeneration = again?.key === key ? again : undefined;

  const regenerate = () => {
    setAgain({ key, state: 'running' });
    regenerateSummary(repository, merge, new AbortController().signal)
      .then((result) => {
        setAgain({ key, state: 'done', result });
        // The remembered view and the browser's copy still hold the earlier summary.
        if (result.state === 'ready') void loadView(repository, merge, { fresh: true }).catch(() => undefined);
      })
      .catch(() => setAgain({ key, state: 'done' }));
  };

  if (!summary || summary.state === 'pending') {
    return (
      <div className="summary-slot">
        <Skeleton label="Writing the summary…" rows={4} />
      </div>
    );
  }
  const current: SummaryResult = regeneration?.result ?? summary;
  if (current.state === 'fallback') {
    // A failed regeneration keeps the earlier summary and says why a new one was not written.
    const kept = summary.state === 'ready' ? summary : undefined;
    const notice = current.reason === 'unavailable' ? undefined : current.message;
    return (
      <>
        {kept && <SummaryBody submitted={submitted} result={kept} regenerating={false} onRegenerate={regenerate} onSelectPath={onSelectPath} />}
        {notice && (
          <p className="summary-caption" role="status">
            {notice}
          </p>
        )}
      </>
    );
  }
  return <SummaryBody submitted={submitted} result={current} regenerating={regeneration?.state === 'running'} onRegenerate={regenerate} onSelectPath={onSelectPath} />;
}
