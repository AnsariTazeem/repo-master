import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, ChevronLeft, ChevronRight } from 'lucide-react';
import {
  readFilePatch,
  type FilePatchResponse,
  type PatchLine,
  type MergeInventory,
  type MergeRecord,
  type RepositorySummary,
} from '../api.ts';
import { scrollRowIntoView } from '../file-graph.ts';
import { stepHunk } from '../hunk-steps.ts';
import { hunkSourceLinks } from '../hunk-source.ts';
import { useLoad, type Loadable } from '../hooks.ts';
import { statusLabels } from '../format.ts';
import { RevisionComparison } from './revision-comparison.tsx';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import { highlightLine, syntaxLanguage } from '../syntax.ts';
import { Skeleton } from './states.tsx';

export function DiffInventory({
  merge,
  inventory,
  selectedPath,
  onSelectPath,
}: {
  merge: MergeRecord;
  inventory: Loadable<MergeInventory>;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
}) {
  const rows = useRef<HTMLTableSectionElement>(null);
  useEffect(() => {
    scrollRowIntoView(rows.current?.rows ?? [], selectedPath);
  }, [selectedPath]);

  let body;
  if (inventory.state === 'loading') {
    body = <Skeleton label="Reading the changed paths…" rows={4} />;
  } else if (inventory.state === 'error' || inventory.value.state === 'unavailable') {
    body = (
      <div className="unavailable" role="status">
        <strong>Comparison unavailable</strong>
        <p>
          {inventory.state === 'ready' && inventory.value.state === 'unavailable'
            ? inventory.value.reason
            : 'The inventory service could not be reached.'}{' '}
          No file inventory is shown for this merge.
        </p>
      </div>
    );
  } else if (!inventory.value.files.length) {
    body = <p role="status">The pinned revisions have identical trees.</p>;
  } else {
    const counts = inventory.value.lineCounts;
    body = (
      <table className="inventory">
        <caption>{inventory.value.files.length} changed paths</caption>
        <thead>
          <tr>
            <th scope="col">Status</th>
            <th scope="col">Path</th>
            <th scope="col">Lines</th>
          </tr>
        </thead>
        <tbody ref={rows}>
          {inventory.value.files.map((file) => (
            <tr
              key={file.path}
              data-path={file.path}
              aria-current={file.path === selectedPath ? 'true' : undefined}
              className={file.path === selectedPath ? 'is-selected' : undefined}
            >
              <td>
                <span className={`status status-${file.status}`}>{statusLabels[file.status]}</span>
              </td>
              <td>
                <button
                  type="button"
                  className="path-button"
                  aria-pressed={file.path === selectedPath}
                  onClick={() => onSelectPath(file.path)}
                >
                  <code>{file.path}</code>
                </button>
              </td>
              <td className="line-counts">
                {counts?.[file.path] ? (
                  <>
                    <span className="count-add">+{counts[file.path].added}</span> <span className="count-remove">−{counts[file.path].removed}</span>
                  </>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  return (
    <div className="diff-inventory">
      <div className="diff-context">
        <a className="diff-pr-link" href={merge.url} target="_blank" rel="noreferrer">
          PR #{merge.number} <ArrowUpRight size={13} aria-hidden="true" />
        </a>
        <details className="diff-revisions">
          <summary>Compared revisions</summary>
          <RevisionComparison before={merge.before} after={merge.landed} basis={merge.basis} />
        </details>
      </div>
      {(merge.label || merge.basis === 'submitted-patch') && <p className="merge-label">{merge.label || 'Submitted patch only. The exact landed changes could not be established.'}</p>}
      <div className="diff-paths">{body}</div>
    </div>
  );
}

const markers = { context: ' ', add: '+', remove: '-' } as const;
const kindLabels = { context: 'Unchanged', add: 'Added', remove: 'Removed' } as const;

interface FileHunksProps {
  repository: RepositorySummary;
  merge: MergeRecord;
  path: string;
  status?: ChangedPath['status'];
}

export function FileHunks(props: FileHunksProps) {
  const { repository, merge, path } = props;
  const scope = JSON.stringify([repository.id, merge.number, merge.before, merge.landed, path]);
  return <FileHunksSelection key={scope} scope={scope} {...props} />;
}

function FileHunksSelection({ repository, merge, path, status, scope }: FileHunksProps & { scope: string }) {
  const [attempt, setAttempt] = useState(0);
  const retried = useRef<number | undefined>(undefined);
  const section = useRef<HTMLElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const patch = useLoad(async (signal) => {
    const result = await readFilePatch(repository, merge.number, path, signal);
    // Move focus before the retry control disappears, but only if the reader still owns it.
    if (attempt > 0 && !signal.aborted && retryButton.current && document.activeElement === retryButton.current) {
      section.current?.focus();
    }
    return result;
  }, scope + ':' + attempt);
  const retrying = attempt > 0 && (!patch || patch.state === 'loading');
  const retry = () => {
    if (patch?.state !== 'error' || retried.current === attempt) return;
    retried.current = attempt;
    setAttempt(attempt + 1);
  };
  let body;
  if (retrying || patch?.state === 'error') {
    body = (
      <div className="unavailable">
        <div role="status">
          <strong>{retrying ? 'Reading the patch…' : 'Patch unavailable'}</strong>
          <p>{retrying ? 'Retrying the selected file.' : 'The patch service could not be reached.'}</p>
        </div>
        <button ref={retryButton} type="button" aria-label="Retry patch" aria-disabled={retrying} onClick={retry}>
          {retrying ? 'Retrying…' : 'Retry patch'}
        </button>
      </div>
    );
  } else if (!patch || patch.state === 'loading') body = <Skeleton label="Reading the patch…" rows={6} />;
  else if (patch.value.state === 'binary') {
    body = (
      <p role="status" className="binary-row" data-binary="true">
        Binary file, {sizeLabel(patch.value.sizes.before)} → {sizeLabel(patch.value.sizes.after)}
      </p>
    );
  } else if (patch.value.state !== 'available') {
    body = (
      <div className="unavailable" role="status">
        <strong>Patch {patch.value.state === 'not-changed' ? 'unavailable' : patchStatusLabels[patch.value.state]}</strong>
        <p>{'reason' in patch.value ? patch.value.reason : 'This path is not part of the merge.'}</p>
      </div>
    );
  } else if (!patch.value.hunks.length) {
    body = <p role="status">No line changes are recorded for this file, for example a mode change.</p>;
  } else {
    body = <HunkList key={`${repository.id}:${merge.number}:${path}`} patch={patch.value} repository={repository} merge={merge} path={path} />;
  }

  return (
    <section ref={section} className="hunks" aria-labelledby="hunks-heading" tabIndex={-1}>
      <h2 id="hunks-heading">
        Patch{status && <span className={`status status-${status}`}> {statusLabels[status]}</span>}{' '}
        <code>{path}</code>
      </h2>
      {body}
    </section>
  );
}

const sizeLabel = (bytes?: number) => (bytes === undefined ? 'none' : bytes < 1024 ? `${bytes} B` : `${Math.round((bytes / 1024) * 10) / 10} KiB`);

function HunkList({ patch, repository, merge, path }: {
  patch: Extract<FilePatchResponse, { state: 'available' }>;
  repository: RepositorySummary;
  merge: MergeRecord;
  path: string;
}) {
  const { hunks } = patch;
  const language = syntaxLanguage(path);
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const sources = hunkSourceLinks(repository, merge, path, patch, active);
  const step = (delta: -1 | 1) => {
    const next = stepHunk(active, delta, hunks.length);
    setActive(next);
    list.current?.querySelector(`[data-hunk="${next}"]`)?.scrollIntoView?.({ block: 'nearest' });
  };
  return (
    <>
      <div className="hunk-steps" role="group" aria-label="Step through hunks">
        <button type="button" onClick={() => step(-1)} disabled={active === 0}>
          <ChevronLeft size={13} aria-hidden="true" /> Previous hunk
        </button>
        <span role="status">
          Hunk {active + 1} of {hunks.length}
        </span>
        <button type="button" onClick={() => step(1)} disabled={active >= hunks.length - 1}>
          Next hunk <ChevronRight size={13} aria-hidden="true" />
        </button>
      </div>
      {sources.length > 0 && (
        <div className="impact-source-actions" role="group" aria-label="Active hunk source">
          {sources.map(({ label, href, start, end }) => (
            <a key={label} className="impact-source-link" href={href} target="_blank" rel="noreferrer">
              {label}: {start === end ? `line ${start}` : `lines ${start}–${end}`}
            </a>
          ))}
        </div>
      )}
      <div ref={list} className="patch-lines">
        {hunks.map((hunk, index) => (
        <table
          className={`hunk${index === active ? ' is-active' : ''}`}
          key={`${hunk.oldStart}:${hunk.newStart}`}
          data-hunk={index}
          aria-current={index === active ? 'true' : undefined}
        >
        <caption>
          <code>
            @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
          </code>{' '}
          {hunk.section}
        </caption>
        <tbody>
          {hunk.lines.map((line: PatchLine, lineIndex) => (
            <tr key={lineIndex} className={`line line-${line.kind}`}>
              <td className="line-number" aria-label="Old line">
                {line.oldLine}
              </td>
              <td className="line-number" aria-label="New line">
                {line.newLine}
              </td>
              <td className="line-text">
                <span className="visually-hidden">{kindLabels[line.kind]}: </span>
                <span aria-hidden="true">{markers[line.kind]}</span>
                <code>
                  {language
                    ? highlightLine(language, line.text).map((segment, index) =>
                        segment.kind ? (
                          <span key={index} className={`tok tok-${segment.kind}`}>
                            {segment.text}
                          </span>
                        ) : (
                          segment.text
                        ),
                      )
                    : line.text}
                </code>
                {line.noNewline && <em className="no-newline"> No newline at end of file</em>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
        ))}
      </div>
    </>
  );
}

const patchStatusLabels = {
  binary: 'is binary',
  missing: 'has missing file data',
  oversized: 'is too large to show',
  unavailable: 'is unavailable',
} as const;
