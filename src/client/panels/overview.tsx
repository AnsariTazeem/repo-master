import { useState } from 'react';
import {
  type IndexingState,
  type RepositorySummary,
  type OverviewReport,
  type OverviewResult,
} from '../api.ts';
import { IndexingNotice } from './indexing.tsx';
import { initiallyOpenGroups, overviewBudget, overviewStats, overviewSummary, visibleItems } from '../overview-view.ts';
import { type Loadable } from '../hooks.ts';
import { statusLabels, plural } from '../format.ts';
import { Skeleton } from './states.tsx';
import { OverviewSummary } from './overview-summary.tsx';
import type { MergeView } from '../merge-views.ts';

function OverviewGroups({
  report,
  repository,
  summary,
  summaryPaused,
  fallbackTitle,
  onOpenDiff,
  onSelectPath,
}: {
  report: OverviewReport;
  summary?: MergeView['summary'];
  summaryPaused?: boolean;
  repository?: RepositorySummary;
  fallbackTitle?: string;
  onOpenDiff: () => void;
  onSelectPath: (path: string) => void;
}) {
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const initiallyOpen = initiallyOpenGroups(report.groups);
  const symbolsByPath = new Map(report.symbols.map((entry) => [entry.path, entry.symbols]));

  return (
    <div className="overview">
      <header className="overview-head">
        <h3 className="overview-title">
          <span className="overview-number">#{report.merge}</span> {report.title ?? fallbackTitle ?? 'Pull request'}
        </h3>
        <p className="overview-labels">
          <code>{report.baseLabel}</code> → <code>{report.mergeLabel}</code>
        </p>
      </header>
      {repository && !(summaryPaused && summary?.state === 'pending') && <OverviewSummary repository={repository} merge={report.merge} summary={summary} onSelectPath={onSelectPath} />}
      <p className="overview-summary">{overviewSummary(report)}</p>
      <dl className="overview-stats" aria-label="Pull request statistics">
        {overviewStats(report).map((stat) => (
          <div key={stat.label} className="overview-stat">
            <dt>{stat.label}</dt>
            <dd className={stat.tone}>
              {stat.action ? (
                <button type="button" className="count-link" onClick={onOpenDiff} title="Open the full inventory in Diff">
                  {stat.value}
                </button>
              ) : (
                stat.value
              )}
            </dd>
          </div>
        ))}
      </dl>
      {report.groups.length === 0 && <p>The pinned revisions have identical trees.</p>}
      {report.groups.map((group) => {
        const open = toggled[group.id] ?? initiallyOpen.has(group.id);
        const files = visibleItems(group.files, overviewBudget.groupFiles, expanded[group.id] === true);
        return (
          <section key={group.id} className="overview-group" data-group={group.id} aria-label={group.label}>
            <h3>
              <button
                type="button"
                className="overview-toggle"
                aria-expanded={open}
                onClick={() => setToggled({ ...toggled, [group.id]: !open })}
              >
                {group.label}
              </button>{' '}
              <button type="button" className="count-link" data-count={group.id} onClick={onOpenDiff} title="Open the full inventory in Diff">
                {plural(group.count, 'file')}
              </button>
            </h3>
            {open && (
              <>
                <ul className="overview-files">
                  {files.shown.map((file) => {
                    const symbols = visibleItems(symbolsByPath.get(file.path) ?? [], overviewBudget.fileSymbols, expanded[group.id] === true);
                    return (
                      <li key={file.path}>
                        <span className={`status status-${file.status}`}>{statusLabels[file.status]}</span>{' '}
                        <button type="button" className="path-button" onClick={() => onSelectPath(file.path)}>
                          <code>{file.path}</code>
                        </button>
                        {symbols.shown.length > 0 && (
                          <ul className="overview-symbols" aria-label={`Changed symbols in ${file.path}`}>
                            {symbols.shown.map((symbol) => (
                              <li key={symbol.id}>
                                <code>{symbol.name}</code> <span className="impact-note">{symbol.side === 'removed' ? `removed ${symbol.kind}` : symbol.kind}</span>
                              </li>
                            ))}
                            {symbols.hidden > 0 && <li className="impact-note">{plural(symbols.hidden, 'more symbol')} not shown</li>}
                          </ul>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {files.hidden > 0 && (
                  <button type="button" className="overview-expand" onClick={() => setExpanded({ ...expanded, [group.id]: true })}>
                    Show {files.hidden} more {files.hidden === 1 ? 'file' : 'files'}
                  </button>
                )}
              </>
            )}
          </section>
        );
      })}
      <p className={`overview-coverage coverage-${report.coverage.state}`} data-coverage={report.coverage.state}>
        <strong>Coverage:</strong> {report.coverage.sentence}
      </p>
    </div>
  );
}

export function OverviewPanel({
  overview,
  title,
  repository,
  summary,
  summaryPaused,
  onOpenDiff,
  onSelectPath,
}: {
  /** The written summary's state from the merge view. */
  summary?: MergeView['summary'];
  summaryPaused?: boolean;
  /** Title the merge list already shows, used until the report carries one. */
  title?: string;
  overview?: Loadable<OverviewResult | IndexingState>;
  repository?: RepositorySummary;
  onOpenDiff: () => void;
  onSelectPath: (path: string) => void;
}) {
  if (!overview) return <p>Select a merged PR to see what landed.</p>;
  if (overview.state === 'loading') return <Skeleton label="Reading the overview…" rows={4} />;
  if (overview.state === 'error') {
    return (
      <div className="unavailable" role="status">
        <strong>Overview unavailable</strong>
        <p>The overview service could not be reached.</p>
      </div>
    );
  }
  if (overview.value.state === 'indexing') return <IndexingNotice title="Indexing this merge" state={overview.value} />;
  if (overview.value.state === 'unavailable') {
    return (
      <div className="unavailable" role="status">
        <strong>Overview unavailable</strong>
        <p>{overview.value.reason}</p>
      </div>
    );
  }
  const report = overview.value;
  return <OverviewGroups key={`${report.repository}:${report.merge}`} report={report} fallbackTitle={title} repository={repository} summary={summary} summaryPaused={summaryPaused} onOpenDiff={onOpenDiff} onSelectPath={onSelectPath} />;
}
