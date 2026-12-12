import { useState } from 'react';
import {
  type IndexingState,
  type OverviewReport,
  type OverviewResult,
} from '../api.ts';
import { IndexingNotice } from './indexing.tsx';
import { initiallyOpenGroups, overviewBudget, overviewStats, overviewSummary, visibleItems } from '../overview-view.ts';
import { type Loadable } from '../hooks.ts';
import { statusLabels, plural } from '../format.ts';
import { RetryNotice, Skeleton } from './states.tsx';
import { overviewFacts } from '../dock-view.ts';

function OverviewGroups({
  report,
  onOpenDiff,
  onOpenImpact,
  downstream,
  onSelectPath,
}: {
  report: OverviewReport;
  onOpenDiff: () => void;
  onOpenImpact: () => void;
  /** Downstream effects found by the impact analysis, once known. */
  downstream?: number;
  onSelectPath: (path: string) => void;
}) {
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const initiallyOpen = initiallyOpenGroups(report.groups);
  const symbolsByPath = new Map(report.symbols.map((entry) => [entry.path, entry.symbols]));

  return (
    <div className="overview">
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
      {report.groups.length > 0 && (
        <ul className="fact-cards" aria-label="What changed">
          {overviewFacts(report.groups).map((fact) => (
            <li key={fact.title} className="fact-card">
              <strong>{fact.title}</strong>
              <span>{fact.line}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="overview-counts">
        <button type="button" className="count-link count-diff" onClick={onOpenDiff}>
          {plural(report.changedFiles, 'changed file')}
        </button>
        {downstream !== undefined && (
          <button type="button" className="count-link count-impact" onClick={onOpenImpact}>
            {plural(downstream, 'downstream effect')}
          </button>
        )}
      </p>
      {report.groups.length === 0 && <p>The pinned revisions have identical trees.</p>}
      {report.groups.length > 0 && <h3 className="overview-heading">Changed files by group</h3>}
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
  onOpenDiff,
  onOpenImpact,
  downstream,
  onSelectPath,
}: {
  overview?: Loadable<OverviewResult | IndexingState>;
  onOpenDiff: () => void;
  onOpenImpact: () => void;
  downstream?: number;
  onSelectPath: (path: string) => void;
}) {
  if (!overview) return <p>Select a merged PR to see what landed.</p>;
  if (overview.state === 'loading') return <Skeleton label="Reading the overview…" rows={4} />;
  if (overview.state === 'error') {
    return (
      <RetryNotice title="Overview unavailable" onRetry={overview.retry}>
        The overview service could not be reached.
      </RetryNotice>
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
  return <OverviewGroups key={`${report.repository}:${report.merge}`} report={report} onOpenDiff={onOpenDiff} onOpenImpact={onOpenImpact} downstream={downstream} onSelectPath={onSelectPath} />;
}
