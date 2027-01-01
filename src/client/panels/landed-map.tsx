import { useMemo } from 'react';
import { useWorkspace, workspaceStore } from '../store.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import { readPackageMap, readTree, type ImpactReport, type MergeInventory, type MergeRecord, type RepositorySummary } from '../api.ts';
import { useLoad, type Loadable } from '../hooks.ts';
import { isPending } from '../format.ts';
import { collectRepositorySample } from '../repository-graph.ts';
import { Map3dView, type MapVisit } from './map-3d.tsx';
import { ImpactPathMap, type ImpactPathSelection } from './impact.tsx';
import { RepositoryMap } from './repository-map.tsx';
import { PackageMapView } from './package-map.tsx';
import { usesPackageMap } from '../package-map.ts';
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
  /** Recorded tracked-branch revision, or the newest merge for older imports. */
  head?: Loadable<string | undefined>;
  inventory?: Loadable<MergeInventory>;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
  impact?: ImpactPathSelection;
  /** Impact report shown on the map while the Impact tab is active. */
  impactReport?: ImpactReport;
  /** Already loaded evidence, used only by the single-reference lens. */
  /** Opens the Diff for a file. */
  onOpenDiff?: (path: string) => void;
  onAskInChat?: (path: string) => void;
  onClear: () => void;
  onSelectEdge: (index: number) => void;
}) {
  const visit = useMemo<MapVisit>(() => ({}), [repository?.id, merge?.number, head?.state === 'ready' ? head.value : undefined]);
  const directory = useWorkspace((state) => state.mapDirectory);
  const revision = head?.state === 'ready' ? head.value : undefined;
  const headUnavailable = head && head.state !== 'loading' && !revision && !isPending(repository?.status);
  // A large repository opens at package level; the file map reads too much of its tree.
  const packages = useLoad(
    repository && revision ? (signal) => readPackageMap(repository, revision, undefined, signal) : undefined,
    `package-map:${repository?.id}:${revision}`,
  );
  const large = packages?.state === 'ready' && usesPackageMap(packages.value) ? packages.value : undefined;
  const decided = !!packages && packages.state !== 'loading';
  const highlighted = useLoad(
    repository && revision && large && merge ? (signal) => readPackageMap(repository, revision, merge.number, signal) : undefined,
    // The PR may already be selected when the base package-map request finishes.
    // Enabling the scoped read must change the key even if the revision and PR are unchanged.
    `package-map:${repository?.id}:${revision}:${large ? merge?.number : 'waiting'}`,
  );
  const packageMap = large && (merge ? (highlighted?.state === 'ready' ? highlighted.value : undefined) : large);
  const repositoryFiles = useLoad(
    repository && revision && decided && !large ? (signal) => collectRepositorySample((path) => readTree(repository, revision, path, signal)) : undefined,
    `map-files:${repository?.id}:${revision}:${decided && !large}`,
  );
  const landed = inventory?.state === 'ready' && inventory.value.state === 'available' ? inventory.value.files : noFiles;
  const files = useMemo(() => landed, [landed]);

  let body;
  if (!repository) body = null;
  else if (impact) body = <><button type="button" className="map-proof-return" onClick={() => {
    workspaceStore().getState().setImpactSelection(undefined);
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.map-nav-trigger')?.focus());
  }}>Back to map</button><ImpactPathMap selection={impact} comparison={impactReport?.comparison} onSelectEdge={onSelectEdge} /></>;
  else if (revision && large && merge && !packageMap) {
    body = highlighted?.state === 'error'
      ? <Notice title="PR package highlights unavailable">The changed packages could not be loaded. Use the report below to inspect this PR.</Notice>
      : <Skeleton label="Reading PR package changes…" rows={5} />;
  } else if (revision && packageMap) {
    body = (
      <PackageMapView
        repository={repository}
        revision={revision}
        map={packageMap}
        mergeNumber={highlighted?.state === 'ready' ? merge?.number : undefined}
        files={files}
        selectedPath={selectedPath}
        onSelectPath={merge ? onOpenDiff : onSelectPath}
      />
    );
  } else if (headUnavailable || repositoryFiles?.state === 'error') {
    body = (
      <Notice title="Repository map unavailable">The recorded revision could not be read from the local Git data. Reload the page, or add the repository again if this continues.</Notice>
    );
  } else if (!revision || !repositoryFiles || repositoryFiles.state === 'loading') {
    body = <Skeleton label="Reading the repository tree…" rows={5} />;
  } else if (!repositoryFiles.value.files.length && !files.length) {
    const sample = repositoryFiles.value;
    if (sample.unreadDirectories || sample.unvisitedDirectories || sample.omittedEntries || sample.fileLimitReached) {
      body = <Notice title="No files in this map sample">Some folders were not read. Use Explorer to open a folder directly.</Notice>;
    } else {
      body = <p role="status">The recorded revision has no files to map.</p>;
    }
  } else {
    const open = merge ? onOpenDiff : onSelectPath;
    body = (
      <Map3dView key={repository.id + ':' + revision + ':' + (merge?.number ?? '')} visit={visit}
        repository={repository}
        merge={merge}
        revision={revision}
        files={files}
        inventory={inventory?.state === 'ready' ? inventory.value : undefined}
        repositoryFiles={repositoryFiles.value.files}
        sample={repositoryFiles.value}
        impact={impactReport}
        selectedPath={selectedPath}
        onSelectPath={impactReport ? onSelectPath : open}
        onOpenDiff={onOpenDiff}
        onAskInChat={onAskInChat}
        onClear={onClear}
        fallback={
          <RepositoryMap
            repository={repository}
            revision={revision}
            files={files}
            directory={directory}
            onOpenDirectory={workspaceStore().getState().setMapDirectory}
            selectedPath={selectedPath}
            onSelectPath={impactReport ? onSelectPath : (open ?? onSelectPath)}
          />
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
        <Notice title={merge.basis === 'submitted-patch' ? 'Submitted files unavailable' : 'Landed files unavailable'}>The comparison for this merge is unavailable, so no files are highlighted. Pick another merge or try again later.</Notice>
      )}
      {merge && inventory?.state === 'ready' && inventory.value.state === 'available' && !files.length && (
        <Notice title="No files changed" tone="info">The pinned revisions have identical trees, so no files are highlighted.</Notice>
      )}
      {body}
    </section>
  );
}
