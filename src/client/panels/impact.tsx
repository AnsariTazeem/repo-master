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
import { assessRisk, groupByDistance } from '../impact-groups.ts';
import { IndexingNotice } from './indexing.tsx';
import { Skeleton } from './states.tsx';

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

const riskLabels = { low: 'Low', medium: 'Medium', high: 'High' } as const;

const effectNote = (hops: number) => `Possible effect · ${plural(hops, 'hop')}`;

export function ImpactPanel({
  repository,
  impact,
  selection,
  resolved,
  onSelect,
  onExpand,
  onFocus,
}: {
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
      <div className="unavailable" role="status">
        <strong>Impact unavailable</strong>
        <p>The impact service could not be reached.</p>
      </div>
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
  const groups = groupByDistance(report.findings);
  const risk = assessRisk(report);
  return (
    <div className="impact">
      <p className="impact-summary">
        {plural(report.summary.endpoints, 'direct change')}, {plural(report.summary.dependents, 'possible effect')}. A source relationship
        shows what depends on a change. It does not show a runtime result.
      </p>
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
          {report.effects.length > 0 && (
            <section className="impact-effects" aria-label="What each changed file affects">
              <h3>What each changed file affects</h3>
              {report.effects.map((section) => (
                <div key={section.group} className="impact-effect-group" data-effect-group={section.group}>
                  <h4>
                    {section.label} <span className="impact-note">{section.files.length}</span>
                  </h4>
                  <ul>
                    {section.files.map((file) => (
                      <li key={file.path} className="impact-effect" data-effect-path={file.path}>
                        <code title={file.path}>{file.path}</code> <span className="impact-note">{file.summary}</span>
                        {file.lines.length > 0 && (
                          <ul>
                            {file.lines.map((line, index) => (
                              <li key={index}>
                                {line.text}
                                {line.path && line.line !== undefined && (
                                  <>
                                    {' '}
                                    <code className="impact-evidence">
                                      {line.path}:{line.line}
                                    </code>
                                  </>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          )}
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
              <li key={`${limit.kind}:${limit.detail}`}>
                {limit.detail}
                {!limit.kind.startsWith('dependents') && <span className="impact-note"> ({plural(limit.count, 'item')})</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
