import { readSource, type ImpactReport, type ImpactStep, type RepositorySummary } from '../api.ts';
import { citationSourceUrl } from '../chat-view.ts';
import { useLoad } from '../hooks.ts';
import { sourceWindow, spanLabel } from '../impact-graph.ts';
import { isTestPath } from '../impact-groups.ts';
import { describeEdge, edgeProofLabel, isPinnedRevision, proofForPath, type PathProof } from '../impact-proof.ts';
import type { ImpactPathSelection } from './impact.tsx';

/** A file note may name a source line without recording its comparison side. Never infer that pin. */
export function EffectLineSource({ repository, comparison, line }: {
  repository: RepositorySummary;
  comparison: ImpactReport['comparison'];
  line: ImpactReport['effects'][number]['files'][number]['lines'][number];
}) {
  const { path, line: lineNumber, revision } = line;
  if (!path || lineNumber === undefined) return null;
  const before = revision === comparison.before;
  const after = revision === comparison.landed;
  if (!revision || !isPinnedRevision(revision) || !Number.isSafeInteger(lineNumber) || lineNumber < 1 || (!before && !after)) {
    return <> <code className="impact-evidence">{path}:{lineNumber}</code></>;
  }
  const side = before && after ? 'Recorded revision' : before ? 'Before' : 'After';
  return <> <a className="impact-source-link" title={revision}
    href={citationSourceUrl(repository.id, { path, revision, startLine: lineNumber, endLine: lineNumber })}
    target="_blank" rel="noreferrer">{side}: <code>{path}:{lineNumber}</code></a></>;
}

function EdgeSource({ repository, step }: { repository: RepositorySummary; step: ImpactStep }) {
  const range = sourceWindow(step.span);
  const source = useLoad(
    (signal) => readSource(repository, step.revision, step.path, range, signal),
    `source:${repository.id}:${step.revision}:${step.path}:${range.start}:${range.end}`,
  );
  return (
    <section className="edge-source" aria-label="Source span">
      <h5>
        <code>{spanLabel(step)}</code>{' '}
        <a className="impact-source-link" href={citationSourceUrl(repository.id, { path: step.path, revision: step.revision, ...step.span })} target="_blank" rel="noreferrer">
          Open source on GitHub
        </a>
      </h5>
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

function SuggestedChecks({ repository, resolved, comparison, proof }: {
  repository: RepositorySummary;
  resolved: ImpactPathSelection;
  comparison: ImpactReport['comparison'];
  proof: PathProof;
}) {
  const { finding, dependent } = resolved;
  const change = finding.changed;
  const prior = change.side === 'before';
  // A test filename suggests an inspection target, not an assertion, passing test or covered behavior.
  const testEdge = !prior && (dependent ? [dependent] : finding.dependents).find((candidate) =>
    isTestPath(candidate.node.path) && proofForPath(finding, candidate, comparison) !== 'unverified',
  )?.path[0];
  return <section className="impact-next-check" aria-label="Suggested checks">
    <h4>Suggested checks</h4>
    {prior ? <p>Compare the earlier code with the file diff. Look for uses that may still need updating.</p> :
      testEdge ? <p>Inspect <a href={citationSourceUrl(repository.id, { path: testEdge.path, revision: testEdge.revision, ...testEdge.span })}
        target="_blank" rel="noreferrer"><code>{testEdge.path}:{testEdge.span.startLine}</code></a> to see which behavior it tests before running it.</p> :
      dependent && proof === 'file' ? <p>Inspect the file reference to see whether it uses the part that changed.</p> :
      dependent && proof === 'symbol' ? <p>Check whether the edit to <code>{change.name}</code> changes what <code>{dependent.node.name}</code> expects.</p> :
      <p>Review the file diff and identify a test for the behavior that changed.</p>}
    <p className="impact-note">No CI results checked.</p>
  </section>;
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
  const proof = dependent ? proofForPath(finding, dependent, comparison) : 'unverified';
  const active = dependent && step && dependent.path.includes(step) && proof !== 'unverified' ? step : undefined;
  return (
    <section className="impact-evidence-detail" aria-label={`Impact evidence for ${dependent?.node.name ?? change.name}`}>
      <h4>What changed</h4>
      <p><strong>{change.name}</strong> in <code>{change.path}</code></p>
      <div className="impact-source-actions">
        {(['before', 'after'] as const).map((side) => {
          const line = lines?.[side];
          const revision = side === 'before' ? comparison.before : comparison.landed;
          if (!line || !Number.isSafeInteger(line) || line < 1 || !isPinnedRevision(revision)) return null;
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
        {proof === 'unverified' ? <p>No complete source path was verified for this result.</p> : <>
          <p><span className="impact-proof-label">{proof === 'file' ? 'File reference only' :
            dependent.path.length === 1 ? edgeProofLabel(dependent.path[0]) : 'Source dependency chain'}</span>{' · '}
            {proof === 'file' ? 'At least one step identifies a file, not a specific symbol within it.' :
              'The source shows a dependency, not a runtime outcome.'}</p>
          {change.side === 'before' && <p className="impact-note">This path is from the earlier revision; it does not establish a current dependency.</p>}
          <ol className="impact-path" aria-label="Evidenced path">
            {dependent.path.map((edge, index) => (
              <li key={index}>
                <button type="button" aria-pressed={step === edge} onClick={() => onSelectEdge(index)}>
                  {edge.from.name}: {describeEdge(edge)} · <code>{spanLabel(edge)}</code>
                </button>
              </li>
            ))}
          </ol>
          {active && <EdgeSource repository={repository} step={active} />}
        </>}
      </>}
      {finding.traversal === 'unavailable' && <p className="impact-note">Dependents not assessed: {finding.reason}</p>}
      <SuggestedChecks repository={repository} resolved={resolved} comparison={comparison} proof={proof} />
    </section>
  );
}
