import { useMemo } from 'react';
import { useWorkspace, workspaceStore } from '../store.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import { readPackageMap, type ImpactFinding, type MergeInventory, type MergeRecord, type RepositorySummary } from '../api.ts';
import { useLoad, type Loadable } from '../hooks.ts';
import type { ImpactSelection } from '../impact-graph.ts';
import { usesPackageMap } from '../package-map.ts';
import { MapCanvas } from './map-canvas.tsx';
import { PackageMapView } from './package-map.tsx';
import { Skeleton, MergeBanner, Notice } from './states.tsx';

const noFiles: readonly ChangedPath[] = [];

/** The repository as one map; a selected merged PR highlights its landed files and their impact in place. */
export function LandedMap({
  repository,
  merge,
  head,
  inventory,
  selectedPath,
  onSelectPath,
  onOpenDiff = onSelectPath,
  onAskInChat = onSelectPath,
  onClear,
  revision,
  revisionState,
  findings,
  impactSelection,
  onSelectImpact,
  onMergesFor,
}: {
  repository?: RepositorySummary;
  merge?: MergeRecord;
  /** Default branch head, read from the newest recorded merge. */
  head?: Loadable<string | undefined>;
  inventory?: Loadable<MergeInventory>;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
  /** Opens the Diff for a file. */
  onOpenDiff?: (path: string) => void;
  onAskInChat?: (path: string) => void;
  onClear: () => void;
  /** Revision the graph is drawn from: the landed commit of the selected PR, else the branch head. */
  revision?: string;
  revisionState: 'loading' | 'error' | 'ready';
  findings?: readonly ImpactFinding[];
  impactSelection?: ImpactSelection;
  onSelectImpact: (selection: ImpactSelection) => void;
  onMergesFor: (path: string) => void;
}) {
  const headRevision = head?.state === 'ready' ? head.value : undefined;
  // A large repository opens at package level; the scene would read too much of its tree.
  const packages = useLoad(
    repository && headRevision ? (signal) => readPackageMap(repository, headRevision, undefined, signal) : undefined,
    `package-map:${repository?.id}:${headRevision}`,
  );
  const large = packages?.state === 'ready' && usesPackageMap(packages.value) ? packages.value : undefined;
  const decided = !headRevision || (!!packages && packages.state !== 'loading');
  const highlighted = useLoad(
    repository && headRevision && large && merge ? (signal) => readPackageMap(repository, headRevision, merge.number, signal) : undefined,
    `package-map:${repository?.id}:${headRevision}:${merge?.number}`,
  );
  const packageMap = large && (highlighted?.state === 'ready' ? highlighted.value : large);
  const landed = inventory?.state === 'ready' && inventory.value.state === 'available' ? inventory.value.files : noFiles;
  const files = useMemo(() => landed, [landed]);

  let body;
  if (!repository) body = null;
  else if (headRevision && packageMap) {
    body = (
      <PackageMapView
        repository={repository}
        revision={headRevision}
        map={packageMap}
        mergeNumber={highlighted?.state === 'ready' ? merge?.number : undefined}
        files={files}
        selectedPath={selectedPath}
        onSelectPath={merge ? onOpenDiff : onSelectPath}
      />
    );
  } else if (!decided) {
    body = <Skeleton label="Reading the repository tree…" rows={5} />;
  } else {
    body = (
      <SceneView
        key={`${repository.id}:${merge?.number ?? ''}`}
        repository={repository}
        merge={merge}
        revision={revision}
        revisionState={revisionState}
        findings={findings}
        impactSelection={impactSelection}
        onSelectImpact={onSelectImpact}
        onMergesFor={onMergesFor}
        files={files}
        selectedPath={selectedPath}
        onSelectPath={onSelectPath}
        onOpenDiff={onOpenDiff}
        onAskInChat={onAskInChat}
        onClear={onClear}
      />
    );
  }

  return (
    <section className="panel map-area" aria-labelledby="map-heading">
      <h1 id="map-heading" className="sr-only">
        Map
      </h1>
      <p className="sr-only">{merge ? `Merge scope: PR #${merge.number}` : 'The whole repository. Select a merged PR in the Merged PRs tab to mark the files it landed.'}</p>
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

function SceneView({
  repository,
  merge,
  files,
  selectedPath,
  onSelectPath,
  onOpenDiff,
  onAskInChat,
  onClear,
  revision,
  revisionState,
  findings,
  impactSelection,
  onSelectImpact,
  onMergesFor,
}: {
  repository: RepositorySummary;
  merge?: MergeRecord;
  revision?: string;
  revisionState: 'loading' | 'error' | 'ready';
  findings?: readonly ImpactFinding[];
  impactSelection?: ImpactSelection;
  onSelectImpact: (selection: ImpactSelection) => void;
  onMergesFor: (path: string) => void;
  files: readonly ChangedPath[];
  selectedPath?: string;
  onSelectPath: (path: string) => void;
  onOpenDiff: (path: string) => void;
  onAskInChat: (path: string) => void;
  onClear: () => void;
}) {
  const { sceneView, filters, focus, hops, expandedPackages } = useWorkspace((state) => state);
  const actions = workspaceStore().getState();
  return (
    <MapCanvas
      repository={repository}
      revision={revision}
      revisionState={revisionState}
      mergeNumber={merge?.number}
      changed={files}
      findings={findings}
      selectedPath={selectedPath}
      onSelectPath={onSelectPath}
      onOpenDiff={onOpenDiff}
      onAskInChat={onAskInChat}
      onClear={onClear}
      impactSelection={impactSelection}
      onSelectImpact={onSelectImpact}
      view={sceneView}
      onView={actions.setSceneView}
      filters={filters}
      onToggleFilter={actions.toggleFilter}
      focus={focus}
      hops={hops}
      onFocus={actions.setFocus}
      onHops={actions.setHops}
      expanded={expandedPackages}
      onTogglePackage={actions.togglePackage}
      onMergesFor={onMergesFor}
    />
  );
}
