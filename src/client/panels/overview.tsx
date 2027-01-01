import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import {
  type IndexingState,
  type RepositorySummary,
  type OverviewReport,
  type OverviewSymbol,
  type MergeRecord,
  type OverviewResult,
} from '../api.ts';
import { IndexingNotice } from './indexing.tsx';
import { initiallyOpenGroups, overviewBudget, overviewStats, overviewSummary, visibleItems } from '../overview-view.ts';
import { type Loadable } from '../hooks.ts';
import { statusLabels, plural } from '../format.ts';
import { Skeleton } from './states.tsx';
import { RevisionComparison } from './revision-comparison.tsx';
import { OverviewSummary } from './overview-summary.tsx';
import type { MergeView } from '../merge-views.ts';

function OverviewGroups({
  report,
  repository,
  summary,
  summaryPaused,
  fallbackTitle,
  basis,
  impactSymbols,
  onOpenImpact,
  onOpenDiff,
  onSelectPath,
}: {
  report: OverviewReport;
  summary?: MergeView['summary'];
  summaryPaused?: boolean;
  repository?: RepositorySummary;
  fallbackTitle?: string;
  basis?: MergeRecord['basis'];
  impactSymbols?: ReadonlySet<OverviewSymbol>;
  onOpenImpact?: (endpoint: string) => void;
  onOpenDiff: () => void;
  onSelectPath: (path: string) => void;
}) {
  const submitted = basis === 'submitted-patch';
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [expandedSymbols, setExpandedSymbols] = useState<Set<string>>(() => new Set());
  const toggleSymbols = (path: string) => setExpandedSymbols((previous) => {
    const next = new Set(previous);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return next;
  });
  const initiallyOpen = initiallyOpenGroups(report.groups);
  const symbolsByPath = new Map(report.symbols.map((entry) => [entry.path, entry.symbols]));

  return (
    <div className="overview">
      <div className="overview-head">
        <h3 className="overview-title">
          <span className="overview-number">#{report.merge}</span> {report.title ?? fallbackTitle ?? 'Pull request'}
        </h3>
        <details className="diff-revisions overview-revisions">
          <summary>Compared revisions</summary>
          <RevisionComparison before={report.comparison.before} after={report.comparison.landed} basis={basis} />
        </details>
      </div>
      {submitted && <p className="merge-label">Submitted patch only. The exact landed changes could not be established.</p>}
      {repository && !(summaryPaused && summary?.state === 'pending') && <OverviewSummary submitted={submitted} repository={repository} merge={report.merge} summary={summary} onSelectPath={onSelectPath} />}
      <p className="overview-summary">{overviewSummary(report, submitted)}</p>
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
        const groupExpanded = expanded[group.id] === true;
        const files = visibleItems(group.files, overviewBudget.groupFiles, groupExpanded);
        return (
          <section key={group.id} className="overview-group" data-group={group.id} aria-label={group.label}>
            <h3>
              <button
                type="button"
                className="overview-toggle"
                aria-expanded={open}
                onClick={() => setToggled({ ...toggled, [group.id]: !open })}
              >
                <ChevronRight aria-hidden="true" size={14} /> {group.label}
              </button>{' '}
              <button type="button" className="count-link" data-count={group.id} onClick={onOpenDiff} title="Open the full inventory in Diff">
                {plural(group.count, 'file')}
              </button>
            </h3>
            {open && (
              <>
                <ul className="overview-files">
                  {files.shown.map((file) => {
                    const allSymbols = symbolsByPath.get(file.path) ?? [];
                    const fileExpanded = expandedSymbols.has(file.path);
                    const symbols = visibleItems(allSymbols, overviewBudget.fileSymbols, groupExpanded || fileExpanded);
                    const symbolLabel = fileExpanded ? 'Show fewer symbols' : 'Show ' + plural(symbols.hidden, 'more symbol');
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
                                {onOpenImpact && impactSymbols?.has(symbol) && (
                                  <>
                                    {' '}
                                    <button type="button" className="impact-focus"
                                      aria-label={'View in Impact: ' + symbol.name + ' in ' + file.path + (symbol.side === 'removed' ? ' (removed)' : '')}
                                      onClick={() => onOpenImpact(symbol.id)}>
                                      View in Impact
                                    </button>
                                  </>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                        {!groupExpanded && allSymbols.length > overviewBudget.fileSymbols && (
                          <button type="button" className="overview-expand" aria-expanded={fileExpanded}
                            aria-label={symbolLabel + ' in ' + file.path} onClick={() => toggleSymbols(file.path)}>
                            {symbolLabel}
                          </button>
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
  basis,
  repository,
  summary,
  summaryPaused,
  impactSymbols,
  onOpenImpact,
  onOpenDiff,
  onSelectPath,
}: {
  /** The written summary's state from the merge view. */
  summary?: MergeView['summary'];
  summaryPaused?: boolean;
  /** Title the merge list already shows, used until the report carries one. */
  title?: string;
  basis?: MergeRecord['basis'];
  overview?: Loadable<OverviewResult | IndexingState>;
  repository?: RepositorySummary;
  impactSymbols?: ReadonlySet<OverviewSymbol>;
  onOpenImpact?: (endpoint: string) => void;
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
  return <OverviewGroups key={JSON.stringify([report.repository, report.merge, report.comparison.before, report.comparison.landed])} report={report} fallbackTitle={title} basis={basis} repository={repository} summary={summary} summaryPaused={summaryPaused} impactSymbols={impactSymbols} onOpenImpact={onOpenImpact} onOpenDiff={onOpenDiff} onSelectPath={onSelectPath} />;
}
