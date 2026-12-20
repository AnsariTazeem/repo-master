import { readSource, type ImpactReport, type ImpactStep, type RepositorySummary } from '../api.ts';
import { citationSourceUrl } from '../chat-view.ts';
import { useLoad } from '../hooks.ts';
import { sourceWindow, spanLabel } from '../impact-graph.ts';
import type { ImpactPathSelection } from './impact.tsx';

function EdgeSource({ repository, step }: { repository: RepositorySummary; step: ImpactStep }) {
  const range = sourceWindow(step.span);
  const source = useLoad(
    (signal) => readSource(repository, step.revision, step.path, range, signal),
    `source:${repository.id}:${step.revision}:${step.path}:${range.start}:${range.end}`,
  );
  return (
    <section className="edge-source" aria-label="Source span">
      <h3>
        <code>{spanLabel(step)}</code>{' '}
        <a className="impact-source-link" href={citationSourceUrl(repository.id, { path: step.path, revision: step.revision, ...step.span })} target="_blank" rel="noreferrer">
          Open source on GitHub
        </a>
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

/** The change and its dependency edges are independent pieces of evidence, pinned to the side that owns each line. */
export function ImpactEvidence({ repository, resolved, comparison, onSelectEdge, onOpenDiff }: {
  repository: RepositorySummary;
  resolved: ImpactPathSelection;
  comparison: ImpactReport['comparison'];
  onSelectEdge: (index: number) => void;
  onOpenDiff: (path: string) => void;
}) {
  const { finding, dependent, step } = resolved;
  const change = finding.changed;
  const lines = change.lines;
  const pinned = (edge: ImpactStep) => (edge.revision === comparison.before || edge.revision === comparison.landed)
    && edge.path !== '' && edge.span.startLine > 0 && edge.span.endLine >= edge.span.startLine;
  return (
    <section className="impact-evidence-detail" aria-label={`Impact evidence for ${dependent?.node.name ?? change.name}`}>
      <h4>What changed</h4>
      <p><strong>{change.name}</strong> in <code>{change.path}</code></p>
      <div className="impact-source-actions">
        {(['before', 'after'] as const).map((side) => {
          const line = lines?.[side];
          if (!line) return null;
          const revision = side === 'before' ? comparison.before : comparison.landed;
          return (
            <a key={side} href={citationSourceUrl(repository.id, { path: change.path, revision, startLine: line, endLine: line })} target="_blank" rel="noreferrer">
              {side === 'before' ? 'Before' : 'After'}: line {line}
            </a>
          );
        })}
        <button type="button" className="impact-focus" onClick={() => onOpenDiff(change.path)}>Open file diff</button>
      </div>
      {!lines?.before && !lines?.after && <p className="impact-note">No individual changed line was mapped for this finding.</p>}
      {dependent && <>
        <h4>Why it may be affected</h4>
        {dependent.path.length > 0 && <p>
          {dependent.node.name} has a source dependency on {change.name}{dependent.hops > 1 ? ` through ${dependent.hops} steps` : ''}.
          {' '}This does not establish a runtime failure.
        </p>}
        {change.side === 'before' && <p className="impact-note">This path comes from the earlier revision; it does not establish a current caller.</p>}
        {dependent.path.length === 0 ? <p>No source path was recorded for this result.</p> :
          <ol className="impact-path" aria-label="Evidenced path">
            {dependent.path.map((edge, index) => (
              <li key={index}>
                {pinned(edge) ? <button type="button" aria-pressed={step === edge} onClick={() => onSelectEdge(index)}>
                  {edge.from.name} {edge.kind} {edge.to.name} · <code>{spanLabel(edge)}</code>
                </button> : <span>{edge.from.name} → {edge.to.name}: no pinned source available</span>}
              </li>
            ))}
          </ol>}
        {step && pinned(step) && <>
          {step.basis === 'file' && <p className="impact-note">Resolved to a file, not an individual symbol.</p>}
          <EdgeSource repository={repository} step={step} />
        </>}
      </>}
      {finding.traversal === 'unavailable' && <p className="impact-note">Dependents not assessed: {finding.reason}</p>}
    </section>
  );
}
