import { useState } from 'react';
import {
  readSource,
  type ImpactDependent,
  type IndexingState,
  type ImpactFinding,
  type ImpactResult,
  type ImpactStep,
  type RepositorySummary,
} from '../api.ts';
import { isSelectKey } from '../file-graph.ts';
import { impactGraphLayout, impactRowY, layoutImpactPath, roleLabels, sourceWindow, spanLabel, type ImpactSelection } from '../impact-graph.ts';
import { useLoad, type Loadable } from '../hooks.ts';
import { plural } from '../format.ts';
import { callPath, callPathTitle, groupDependents } from '../dock-view.ts';
import type { MapFilters } from '../map-scene.ts';
import { assessRisk, groupByDistance } from '../impact-groups.ts';
import { coverageBullets } from '../state-view.ts';
import { IndexingNotice } from './indexing.tsx';
import { Notice, RetryNotice, Skeleton } from './states.tsx';

export interface ImpactPathSelection {
  finding: ImpactFinding;
  dependent?: ImpactDependent;
  step?: ImpactStep;
}

export function ImpactPathMap({
  selection,
  onSelectEdge,
}: {
  selection: ImpactPathSelection;
  onSelectEdge: (index: number) => void;
}) {
  const { finding, dependent, step } = selection;
  const graph = layoutImpactPath(finding.changed, dependent);
  const { padding, labelX } = impactGraphLayout;
  const x = padding + 9;
  const summary = dependent
    ? `${dependent.node.name} depends on ${finding.changed.name} through ${plural(dependent.hops, 'hop')}`
    : `${finding.changed.name} changed in this merge`;
  return (
    <figure className="file-graph impact-graph">
      <ul className="graph-legend" aria-label="Impact legend">
        <li className="impact-changed">
          <span className="legend-mark" aria-hidden="true" />
          {roleLabels.changed}
        </li>
        {dependent && (
          <li className="impact-dependent">
            <span className="legend-mark" aria-hidden="true" />
            {roleLabels.dependent}
          </li>
        )}
      </ul>
      <div className="graph-canvas">
        <svg viewBox={`0 0 ${graph.width} ${graph.height}`} width={graph.width} height={graph.height} role="img" aria-label={summary}>
          <g className="graph-edges">
            {graph.edges.map((edge) => {
              const evidence = dependent!.path[edge.index];
              const top = impactRowY(edge.fromRow);
              const bottom = impactRowY(edge.toRow);
              const middle = (top + bottom) / 2;
              const selected = step === evidence;
              const label = `${evidence.kind} at ${spanLabel(evidence)}`;
              return (
                <g
                  key={edge.index}
                  className={`impact-edge${selected ? ' is-selected' : ''}`}
                  data-edge={edge.index}
                  role="button"
                  tabIndex={0}
                  aria-pressed={selected}
                  aria-label={`Show source for ${evidence.from.name} ${label}`}
                  onClick={() => onSelectEdge(edge.index)}
                  onKeyDown={(event) => {
                    if (!isSelectKey(event.key)) return;
                    event.preventDefault();
                    onSelectEdge(edge.index);
                  }}
                >
                  <title>{label}</title>
                  <path d={`M${x} ${top + 10}V${bottom - 10}`} />
                  <text x={x + 14} y={middle} dominantBaseline="central">
                    {evidence.kind} · line {evidence.span.startLine}
                  </text>
                </g>
              );
            })}
          </g>
          {graph.nodes.map((node) => {
            const y = impactRowY(node.row);
            return (
              <g key={node.id} className={`graph-node impact-node impact-${node.role}`} data-role={node.role} data-id={node.id}>
                <title>{`${roleLabels[node.role]}: ${node.path}`}</title>
                <circle cx={x} cy={y} r={9} />
                <text x={x + labelX - 9} y={y} dominantBaseline="central">
                  {node.label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <figcaption>
        {summary}. {dependent ? 'Select a line on the path to see its source span.' : 'Select a possible effect to see its path.'}
      </figcaption>
    </figure>
  );
}

function EdgeSource({ repository, step }: { repository: RepositorySummary; step: ImpactStep }) {
  const range = sourceWindow(step.span);
  const source = useLoad(
    (signal) => readSource(repository, step.revision, step.path, range, signal),
    `source:${repository.id}:${step.revision}:${step.path}:${range.start}:${range.end}`,
  );
  return (
    <section className="edge-source" aria-label="Source span">
      <h3>
        <code>{spanLabel(step)}</code>
      </h3>
      <p>
        {step.from.name} {step.kind} {step.to.name}
      </p>
      {!source || source.state === 'loading' ? (
        <p role="status">Reading the source…</p>
      ) : source.state === 'error' ? (
        <p role="status">The source for this span is unavailable.</p>
      ) : (
        <table className="hunk">
          <tbody>
            {source.value.lines.map((line) => {
              const inside = line.number >= step.span.startLine && line.number <= step.span.endLine;
              return (
                <tr key={line.number} className={inside ? 'line line-span' : 'line'}>
                  <td className="line-number">{line.number}</td>
                  <td className="line-text">
                    <code>{line.text}</code>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** The path from a dependent down to the changed code as connected boxes, with the source line of the chosen relation. */
function CallPathView({
  repository,
  selection,
  onSelectStep,
}: {
  repository: RepositorySummary;
  selection: ImpactPathSelection;
  onSelectStep: (index: number) => void;
}) {
  const { dependent, step } = selection;
  const path = callPath(dependent!, selection.finding.dependency);
  const [onDependency, setOnDependency] = useState(false);
  const dependencyStep = selection.finding.dependency;
  const chosen = onDependency && dependencyStep ? dependencyStep : (step ?? path.steps[0]);
  const range = chosen ? sourceWindow(chosen.span) : undefined;
  const source = useLoad(
    chosen && range ? (signal) => readSource(repository, chosen.revision, chosen.path, { start: chosen.span.startLine, end: chosen.span.startLine }, signal) : undefined,
    `call-source:${repository.id}:${chosen?.revision}:${chosen?.path}:${chosen?.span.startLine}`,
  );
  const line = source?.state === 'ready' ? source.value.lines.find((item) => item.number === chosen!.span.startLine)?.text.trim() : undefined;
  return (
    <section className="call-path" aria-label="Call path">
      <div className="call-path-head">
        <h3>{callPathTitle(path)}</h3>
        <span className="impact-note">Caller → callee</span>
      </div>
      <ol className="call-boxes">
        {path.boxes.map((box, index) => (
          <li key={`${box.id}:${index}`} className="call-box-item">
            <div className={`call-box call-box-${box.role === 'Caller' ? 'caller' : box.role === 'Changed function' ? 'changed' : 'via'}`} title={box.path}>
              <span>{box.role}</span>
              <strong>{box.name}</strong>
            </div>
            {index < path.arrows.length && (
              <button type="button" className="call-arrow" aria-pressed={chosen === path.steps[index]} onClick={() => {
                  const isDependency = Boolean(dependencyStep) && index === path.steps.length - 1;
                  setOnDependency(isDependency);
                  if (!isDependency) onSelectStep(index);
                }}>
                <span>{path.arrows[index]}</span>
                <svg viewBox="0 0 48 8" aria-hidden="true">
                  <path d="M0 4H46M41 1l5 3-5 3" />
                </svg>
              </button>
            )}
          </li>
        ))}
      </ol>
      {chosen && (
        <p className="call-source">
          <span>Source</span> <code>{spanLabel(chosen)}</code>{' '}
          {line ? <code className="call-line">{line}</code> : source?.state === 'error' ? <span className="impact-note">Source unavailable</span> : null}
        </p>
      )}
    </section>
  );
}

const riskLabels = { low: 'Low', medium: 'Medium', high: 'High' } as const;

const effectNote = (hops: number) => `Possible effect · ${plural(hops, 'hop')}`;

export function ImpactPanel({
  repository,
  impact,
  selection,
  resolved,
  onSelect,
  onExpand,
  filters,
  onFocus,
}: {
  filters: MapFilters;
  repository: RepositorySummary;
  impact?: Loadable<ImpactResult | IndexingState>;
  selection?: ImpactSelection;
  resolved?: ImpactPathSelection;
  onSelect: (selection: ImpactSelection) => void;
  onExpand: (endpoint: string) => void;
  /** Focuses a file on the map. */
  onFocus: (path: string) => void;
}) {
  if (!impact) return <p>Select a merged PR to see what depends on its changes.</p>;
  if (impact.state === 'loading') return <Skeleton label="Reading the impact…" rows={4} />;
  if (impact.state === 'error') {
    return (
      <RetryNotice title="Impact unavailable" onRetry={impact.retry}>
        The impact service could not be reached.
      </RetryNotice>
    );
  }
  const report = impact.value;
  if (report.state === 'indexing') return <IndexingNotice title="Indexing this merge" state={report} />;
  if (report.state === 'unavailable') {
    return (
      <div className="unavailable" role="status">
        <strong>Impact unavailable</strong>
        <p>{report.reason}</p>
      </div>
    );
  }

  const selectedFinding = resolved?.finding;
  // The map filters also narrow the dock: a dependent is listed only when its kind and every relation on its path are shown.
  const allowed = new Set(groupDependents(report.findings, filters).flatMap((group) => group.items.map(({ finding, dependent }) => `${finding.changed.id}:${dependent.node.id}`)));
  const groups = groupByDistance(report.findings)
    .map((group) => ({ ...group, items: group.items.filter((item) => !item.dependent || allowed.has(`${item.endpoint}:${item.dependent}`)) }))
    .filter((group) => group.items.length > 0);
  const risk = assessRisk(report);
  const firstFinding = report.findings.find((finding) => finding.dependents.length > 0);
  const shownPath: ImpactPathSelection | undefined =
    resolved?.dependent && resolved.finding
      ? resolved
      : firstFinding && !selection?.endpoint
        ? { finding: firstFinding, dependent: firstFinding.dependents[0], step: firstFinding.dependents[0].path[0] }
        : undefined;
  return (
    <div className="impact">
      {report.coverage.limits.length > 0 && (
        <Notice title="Partial coverage" items={coverageBullets(report.coverage.limits)}>
          Not covered:
        </Notice>
      )}
      <p className="impact-summary">
        {plural(report.summary.endpoints, 'direct change')}, {plural(report.summary.dependents, 'possible effect')}. A source relationship
        shows what depends on a change. It does not show a runtime result.
      </p>
      {shownPath && <CallPathView key={`${shownPath.finding.id}:${shownPath.dependent?.node.id}`} repository={repository} selection={shownPath} onSelectStep={(index) => onSelect({ endpoint: shownPath.finding.changed.id, dependent: shownPath.dependent?.node.id, edge: index })} />}
      <div className="impact-layout">
        <div className="impact-findings" aria-label="Impact findings">
          <section className={`impact-risk risk-${risk.level}`} aria-label="Risk level">
            <h3>
              Risk <strong className="impact-risk-level">{riskLabels[risk.level]}</strong>
            </h3>
            <ul>
              {risk.drivers.map((driver) => (
                <li key={driver}>{driver}</li>
              ))}
            </ul>
          </section>
          {groups.map((group) => (
            <section key={group.id} className="impact-group" data-distance={group.id} aria-label={group.label}>
              <h3>
                {group.label} <span className="impact-note">{group.items.length}</span>
              </h3>
              <ul>
                {group.items.map((item) => {
                  const endpointSelected = selection?.endpoint === item.endpoint;
                  const pressed = endpointSelected && (item.dependent ? selection?.dependent === item.dependent : !selection?.dependent);
                  return (
                    <li key={`${item.endpoint}:${item.dependent ?? ''}`} className="impact-item">
                      <button
                        type="button"
                        className={item.dependent ? 'impact-dependent-button' : 'impact-endpoint'}
                        data-finding={item.name}
                        aria-pressed={pressed}
                        title={item.path}
                        onClick={() => onSelect(item.dependent ? { endpoint: item.endpoint, dependent: item.dependent } : { endpoint: item.endpoint })}
                      >
                        <span className="finding-name">{item.name}</span> <span className="impact-tag">{item.reason}</span>
                      </button>
                      <button type="button" className="impact-focus" aria-label={`Show ${item.name} on the map`} onClick={() => onFocus(item.path)}>
                        Show on map
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          {report.findings.map((finding) => {
            const endpointSelected = selection?.endpoint === finding.changed.id;
            return (
              <div key={finding.id} className="impact-finding">
                {finding.traversal === 'unavailable' && (
                  <p className="impact-note">
                    {finding.changed.name}: {finding.reason}
                  </p>
                )}
                {finding.traversal === 'indexed' && finding.dependents.length === 0 && (
                  <p className="impact-note">
                    No dependents of {finding.changed.name} found within {plural(finding.depth, 'hop')} of the indexed files.
                  </p>
                )}
                {finding.hidden.reason.map((reason) => (
                  <p key={reason} className="impact-note">
                    Not shown: {reason}.
                  </p>
                ))}
                {endpointSelected && finding.traversal === 'indexed' && finding.depth < report.depth.max && finding.hidden.depth > 0 && (
                  <button type="button" className="impact-expand" onClick={() => onExpand(finding.changed.id)}>
                    Expand to {report.depth.max} hops
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <div className="impact-detail">
          {resolved?.dependent ? (
            <>
              <h3>
                {resolved.dependent.node.name} → {selectedFinding!.changed.name}
              </h3>
              <p>
                {effectNote(resolved.dependent.hops)}. Each line is one source relationship, from the depending code down to the changed code.
              </p>
              <ol className="impact-path" aria-label="Evidenced path">
                {resolved.dependent.path.map((step, index) => (
                  <li key={index}>
                    <button
                      type="button"
                      aria-pressed={resolved.step === step}
                      onClick={() => onSelect({ ...selection!, edge: index })}
                    >
                      {step.from.name} {step.kind} {step.to.name} <code>{spanLabel(step)}</code>
                    </button>
                  </li>
                ))}
              </ol>
              {resolved.step && <EdgeSource repository={repository} step={resolved.step} />}
            </>
          ) : selectedFinding ? (
            <p>
              <strong>Direct change:</strong> {selectedFinding.changed.name} was edited in {plural(selectedFinding.changed.hunks.length, 'hunk')} of{' '}
              <code>{selectedFinding.changed.path}</code>. Select a possible effect to see how it depends on this change.
            </p>
          ) : (
            <p>Select a direct change or a possible effect.</p>
          )}
        </div>
      </div>
      {report.coverage.limits.length > 0 && (
        <section className="impact-limits" aria-label="Coverage limits">
          <h3>Coverage limits</h3>
          <ul>
            {report.coverage.limits.map((limit) => (
              <li key={`${limit.kind}:${limit.language ?? limit.detail}`}>
                {limit.detail} <span className="impact-note">({plural(limit.count, 'item')})</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
