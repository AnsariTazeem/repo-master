import { useMemo } from 'react';
import { useWorkspace, workspaceStore } from '../store.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import { readTree, type ImpactReport, type MergeInventory, type MergeRecord, type RepositorySummary } from '../api.ts';
import { useLoad, type Loadable } from '../hooks.ts';
import { collectRepositoryFiles } from '../repository-graph.ts';
import { FileGraphView } from './diff.tsx';
import { Map3dView } from './map-3d.tsx';
import { ImpactPathMap, type ImpactPathSelection } from './impact.tsx';
import { RepositoryMap } from './repository-map.tsx';
import { Skeleton, MergeBanner, Notice } from './states.tsx';

const noFiles: readonly ChangedPath[] = [];

/** The repository as one 3D map; a selected merged PR highlights its landed files in place. */
export function LandedMap({
  repository,
  merge,
  head,
  inventory,
  selectedPath,
  onSelectPath,
  impact,
  impactReport,
  onOpenDiff = onSelectPath,
  onAskInChat = onSelectPath,
  onClear,
  onSelectEdge,
}: {
  repository?: RepositorySummary;
  merge?: MergeRecord;
  /** Default branch head, read from the newest recorded merge. */
  head?: Loadable<string | undefined>;
  inventory?: Loadable<MergeInventory>;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
  impact?: ImpactPathSelection;
  /** Impact report shown on the map while the Impact tab is active. */
  impactReport?: ImpactReport;
  /** Opens the Diff for a file. */
  onOpenDiff?: (path: string) => void;
  onAskInChat?: (path: string) => void;
  onClear: () => void;
  onSelectEdge: (index: number) => void;
}) {
  const directory = useWorkspace((state) => state.mapDirectory);
  const revision = head?.state === 'ready' ? head.value : undefined;
  const repositoryFiles = useLoad(
    repository && revision ? (signal) => collectRepositoryFiles((path) => readTree(repository, revision, path, signal).then((level) => level.entries)) : undefined,
    `map-files:${repository?.id}:${revision}`,
  );
  const landed = inventory?.state === 'ready' && inventory.value.state === 'available' ? inventory.value.files : noFiles;
  const files = useMemo(() => landed, [landed]);

  let body;
  if (!repository) body = null;
  else if (impact) body = <ImpactPathMap selection={impact} onSelectEdge={onSelectEdge} />;
  else if (!head || head.state === 'loading' || !repositoryFiles || repositoryFiles.state === 'loading') {
    body = <Skeleton label="Reading the repository tree…" rows={5} />;
  } else if (!revision || repositoryFiles.state === 'error') {
    body = (
      <Notice title="Repository map unavailable">The tree of the default branch could not be read from the local Git data. Reload the page, or add the repository again if this continues.</Notice>
    );
  } else if (!repositoryFiles.value.length && !files.length) {
    body = <p role="status">The default branch has no files to map.</p>;
  } else {
    const open = merge ? onOpenDiff : onSelectPath;
    body = (
      <Map3dView
        repository={repository}
        merge={merge}
        revision={revision}
        files={files}
        repositoryFiles={repositoryFiles.value}
        impact={impactReport}
        selectedPath={selectedPath}
        onSelectPath={impactReport ? onSelectPath : open}
        onOpenDiff={onOpenDiff}
        onAskInChat={onAskInChat}
        onClear={onClear}
        fallback={
          <>
            {files.length > 0 && (
              <FileGraphView
                repository={repository}
                files={[...files]}
                selectedPath={selectedPath}
                onSelectPath={impactReport ? onSelectPath : open}
              />
            )}
            <RepositoryMap
              repository={repository}
              revision={revision}
              files={files}
              directory={directory}
              onOpenDirectory={workspaceStore().getState().setMapDirectory}
              selectedPath={selectedPath}
              onSelectPath={onSelectPath}
            />
          </>
        }
      />
    );
  }

  return (
    <section className="panel map-area" aria-labelledby="map-heading">
      <h1 id="map-heading" className="sr-only">
        Map
      </h1>
      {merge && <MergeBanner merge={merge} />}
      {merge && (inventory?.state === 'error' || (inventory?.state === 'ready' && inventory.value.state === 'unavailable')) && (
        <Notice title="Landed files unavailable">The comparison for this merge is unavailable, so no files are highlighted. Pick another merge or try again later.</Notice>
      )}
      {merge && inventory?.state === 'ready' && inventory.value.state === 'available' && !files.length && (
        <Notice title="No files changed" tone="info">The pinned revisions have identical trees, so no files are highlighted.</Notice>
      )}
      {body}
    </section>
  );
}
