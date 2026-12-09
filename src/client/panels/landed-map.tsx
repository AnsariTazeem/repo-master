import type { ReactNode } from 'react';
import { useWorkspace, workspaceStore } from '../store.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import {
  type ImpactReport,
  type MergeInventory,
  type MergeRecord,
  type RepositorySummary,
} from '../api.ts';
import { type Loadable } from '../hooks.ts';
import { FileGraphView } from './diff.tsx';
import { Map3dView } from './map-3d.tsx';
import { ImpactPathMap, type ImpactPathSelection } from './impact.tsx';
import { RepositoryMap } from './repository-map.tsx';
import { Tabs } from './tabs.tsx';
import { Skeleton, MergeBanner } from './states.tsx';

export function LandedMap({
  repository,
  merge,
  inventory,
  selectedPath,
  onSelectPath,
  onSelectRepositoryPath = onSelectPath,
  impact,
  impactReport,
  onOpenDiff = onSelectPath,
  onAskInChat = onSelectPath,
  onSelectEdge,
}: {
  repository?: RepositorySummary;
  merge?: MergeRecord;
  inventory?: Loadable<MergeInventory>;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
  /** Called when a changed file is picked in the Repository view. */
  onSelectRepositoryPath?: (path: string) => void;
  impact?: ImpactPathSelection;
  /** Impact report shown on the map while the Impact tab is active. */
  impactReport?: ImpactReport;
  /** Opens the Diff for a file. */
  onOpenDiff?: (path: string) => void;
  onAskInChat?: (path: string) => void;
  onSelectEdge: (index: number) => void;
}) {
  let body;
  if (impact) body = <ImpactPathMap selection={impact} onSelectEdge={onSelectEdge} />;
  else if (!repository || !merge || !inventory) body = null;
  else if (inventory.state === 'loading') body = <Skeleton label="Reading the changed paths…" rows={5} />;
  else if (inventory.state === 'error' || inventory.value.state === 'unavailable') {
    body = (
      <div className="unavailable" role="status">
        <strong>Graph unavailable</strong>
        <p>No landed files are highlighted because the comparison for this merge is unavailable.</p>
      </div>
    );
  } else if (!inventory.value.files.length) {
    body = <p role="status">The pinned revisions have identical trees, so no files are highlighted.</p>;
  } else {
    body = (
      <Map3dView
        repository={repository}
        merge={merge}
        files={inventory.value.files}
        impact={impactReport}
        selectedPath={selectedPath}
        onSelectPath={impactReport ? onSelectPath : onOpenDiff}
        onOpenDiff={onOpenDiff}
        onAskInChat={onAskInChat}
        fallback={
          <FileGraphView
            repository={repository}
            files={inventory.value.files}
            selectedPath={selectedPath}
            onSelectPath={impactReport ? onSelectPath : onOpenDiff}
          />
        }
      />
    );
  }
  if (!impact && repository && merge && inventory) {
    body = (
      <MapViews
        key={`${repository.id}:${merge.number}`}
        repository={repository}
        merge={merge}
        files={inventory.state === 'ready' && inventory.value.state === 'available' ? inventory.value.files : []}
        selectedPath={selectedPath}
        onSelectPath={onSelectRepositoryPath}
        changes={body}
      />
    );
  }

  return (
    <section className="panel map-area" aria-labelledby="map-heading">
      <h1 id="map-heading">Map</h1>
      <p>{merge ? `Merge scope: PR #${merge.number}` : 'Select a merged PR in the Merged PRs tab to map the files it landed.'}</p>
      {merge && <MergeBanner merge={merge} />}
      {body}
    </section>
  );
}

function MapViews({
  repository,
  merge,
  files,
  selectedPath,
  onSelectPath,
  changes,
}: {
  repository: RepositorySummary;
  merge: MergeRecord;
  files: readonly ChangedPath[];
  selectedPath?: string;
  onSelectPath: (path: string) => void;
  changes: ReactNode;
}) {
  const view = useWorkspace((state) => state.mapView);
  const directory = useWorkspace((state) => state.mapDirectory);
  const { setMapView, setMapDirectory: setDirectory } = workspaceStore().getState();
  return (
    <Tabs
      label="Map view"
      idPrefix="map"
      active={view}
      onChange={(id) => setMapView(id as 'changes' | 'repository')}
      tabs={[
        { id: 'changes', label: 'Changed files', content: changes },
        {
          id: 'repository',
          label: 'Repository',
          content: (
            <RepositoryMap
              repository={repository}
              merge={merge}
              files={files}
              directory={directory}
              onOpenDirectory={setDirectory}
              selectedPath={selectedPath}
              onSelectPath={onSelectPath}
            />
          ),
        },
      ]}
    />
  );
}
