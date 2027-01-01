import { useRef } from 'react';
import {
  type ImpactDependent,
  type IndexingState,
  type ImpactFinding,
  type ImpactResult,
  type ImpactReport,
  type MergeRecord,
  type ImpactStep,
  type RepositorySummary,
} from '../api.ts';
import { ImpactEvidence } from './impact-evidence.tsx';
import { isSelectKey } from '../file-graph.ts';
import { impactGraphLayout, impactRowY, layoutImpactPath, roleLabels, spanLabel, type ImpactSelection } from '../impact-graph.ts';
import { type Loadable } from '../hooks.ts';
import { plural } from '../format.ts';
import { groupByDistance, type DistanceGroup } from '../impact-groups.ts';
import { describeImpactCoverage } from '../impact-coverage.ts';
import { edgeProofLabel, proofForPath } from '../impact-proof.ts';
import { ImpactCoverage } from './impact-coverage.tsx';
import { IndexingNotice } from './indexing.tsx';

export interface ImpactPathSelection {
  finding: ImpactFinding;
  dependent?: ImpactDependent;
  step?: ImpactStep;
}

export function ImpactPathMap({
  selection,
  comparison,
  onSelectEdge,
}: {
  selection: ImpactPathSelection;
  comparison?: ImpactReport['comparison'];
  onSelectEdge: (index: number) => void;
}) {
  const { finding, dependent, step } = selection;
  const proof = dependent && comparison ? proofForPath(finding, dependent, comparison) : 'unverified';
  if (dependent && proof === 'unverified') return <p role="status">No complete source path was verified for this result.</p>;
  const graph = layoutImpactPath(finding.changed, dependent);
  const { padding, labelX } = impactGraphLayout;
  const x = padding + 9;
  const revision = finding.changed.side === 'before' ? 'earlier revision' : 'selected revision';
  const summary = dependent
    ? proof === 'file'
      ? `File-level dependency path between ${dependent.node.name} and ${finding.changed.name} in the ${revision}`
      : `${dependent.node.name} has a source dependency on ${finding.changed.name} in the ${revision}, through ${plural(dependent.hops, 'hop')}`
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
              const label = `${edgeProofLabel(evidence)} at ${spanLabel(evidence)}`;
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
                    {edgeProofLabel(evidence)} · line {evidence.span.startLine}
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

export function ImpactPanel({
  repository,
  impact,
  selection,
  resolved,
  onSelect,
  onExpand,
  onFocus,
  onOpenDiff,
  onOpenChangedFiles,
  changedFiles,
  basis,
}: {
  repository: RepositorySummary;
  basis?: MergeRecord['basis'];
  impact?: Loadable<ImpactResult | IndexingState>;
  selection?: ImpactSelection;
  resolved?: ImpactPathSelection;
  onSelect: (selection: ImpactSelection | undefined) => void;
  onExpand: (endpoint: string) => void;
  /** Focuses a file on the map. */
  onFocus: (path: string) => void;
  onOpenDiff: (path: string) => void;
  onOpenChangedFiles: () => void;
  changedFiles?: readonly { path: string }[];
}) {
  const pathsHeading = useRef<HTMLHeadingElement>(null);
  if (!impact) return <p>Select a merged PR to see what depends on its changes.</p>;
  if (impact.state === 'loading') return <p className="unavailable" role="status" aria-busy="true">Checking what depends on this PR…</p>;
  if (impact.state === 'error') {
    return (
      <div className="unavailable" role="status">
        <strong>Impact unavailable</strong>
        <p>The impact service could not be reached.</p>
      </div>
    );
  }
  const report = impact.value;
  if (report.state === 'indexing') return <IndexingNotice title="Checking what depends on this PR" state={report} />;
  if (report.state === 'unavailable') {
    return (
      <div className="unavailable" role="status">
        <strong>Impact unavailable</strong>
        <p>{report.reason}</p>
      </div>
    );
  }

  const coverage = describeImpactCoverage(report, changedFiles);
  const changedPaths = new Set(changedFiles?.map(file => file.path));
  const groups = groupByDistance(coverage.findings);
  const paths = groups.filter(group => group.id !== 'direct');
  const direct = groups.find(group => group.id === 'direct');
  const renderGroup = (group: DistanceGroup) => (
    <section key={group.id} className="impact-group" data-distance={group.id} aria-label={group.label}>
      <h3>
        {group.label} <span className="impact-note">{group.items.length}</span>
      </h3>
      <ul>
        {group.items.map((item) => {
          const label = item.name + ' in ' + item.path;
          const endpointSelected = selection?.endpoint === item.endpoint;
          const pressed = endpointSelected && (item.dependent ? selection?.dependent === item.dependent : !selection?.dependent);
          return (
            <li key={`${item.endpoint}:${item.dependent ?? ''}`} className="impact-item">
              <button
                type="button"
                className={item.dependent ? 'impact-dependent-button' : 'impact-endpoint'}
                data-finding={item.name}
                aria-expanded={pressed}
                aria-label={`${pressed ? 'Hide' : 'Show'} evidence for ${label}`}
                title={item.path}
                onClick={() => onSelect(pressed ? undefined : item.dependent ? { endpoint: item.endpoint, dependent: item.dependent, edge: 0 } : { endpoint: item.endpoint })}
              >
                <span className="finding-name">{item.name}</span> <span className="impact-tag">{item.reason}</span>
                <span className="impact-disclosure">{pressed ? 'Hide evidence' : 'Show evidence'}</span>
                <code className="impact-item-path">{item.path}</code>
              </button>
              <button type="button" className="impact-focus" aria-label={`Show on map: ${label}`} onClick={() => {
                onSelect({ endpoint: item.endpoint, dependent: item.dependent, edge: item.dependent ? 0 : undefined });
                onFocus(item.path);
              }}>
                Show on map
              </button>
              {pressed && resolved && <ImpactEvidence repository={repository} resolved={resolved} comparison={report.comparison}
                onSelectEdge={(edge) => onSelect({ endpoint: item.endpoint, dependent: item.dependent, edge })} onOpenDiff={onOpenDiff} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
  return (
    <div className="impact">
      {basis === 'submitted-patch' && <p className="impact-scope-note"><strong>Submitted patch only.</strong>{' '}
        The exact landed changes could not be established. These links compare the PR’s base and submitted head.</p>}
      <ImpactCoverage report={report} coverage={coverage} onOpenChangedFiles={onOpenChangedFiles}
        onViewEvidence={paths.length ? () => pathsHeading.current?.focus() : undefined} />
      <div className="impact-findings" aria-label="Impact findings">
        {paths.length > 0 && <h2 className="paths-heading" tabIndex={-1} ref={pathsHeading}>Evidence paths</h2>}
        {paths.map(renderGroup)}
        {report.findings.map(finding => selection?.endpoint === finding.changed.id
          && finding.traversal === 'indexed' && finding.depth < report.depth.max && finding.hidden.depth > 0
          ? <button type="button" key={finding.id} className="impact-expand" onClick={() => onExpand(finding.changed.id)}>
              Expand to {report.depth.max} hops
            </button> : null)}
        {(direct || report.effects.length > 0) && <details className="impact-report-context" open={selection && !selection.dependent ? true : undefined}>
          <summary>Changed code details</summary>
          {direct && renderGroup(direct)}
          {report.effects.length > 0 && (
            <section className="impact-effects" aria-label="Changed file notes">
              <h3>Changed file notes</h3>
              {report.effects.map((section) => (
                <div key={section.group} className="impact-effect-group" data-effect-group={section.group}>
                  <h4>
                    {section.label} <span className="impact-note">{section.files.length}</span>
                  </h4>
                  <ul>
                    {section.files.map((file) => (
                      <li key={file.path} className="impact-effect" data-effect-path={file.path}>
                        <code title={file.path}>{file.path}</code> <span className="impact-note">{file.summary}</span>
                        {changedPaths.has(file.path) && (
                          <> <button type="button" className="impact-focus" aria-label={'Open file diff for ' + file.path}
                            onClick={() => onOpenDiff(file.path)}>Open file diff</button></>
                        )}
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
        </details>}
      </div>
    </div>
  );
}
