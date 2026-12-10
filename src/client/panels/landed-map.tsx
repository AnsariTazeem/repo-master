import type { ReactNode } from 'react';
import { useWorkspace, workspaceStore } from '../store.ts';
import type { ChangedPath } from '../../server/git/landed-changes.ts';
import {
  type MergeInventory,
  type MergeRecord,
  type RepositorySummary,
} from '../api.ts';
import { type Loadable } from '../hooks.ts';
import { isPending } from '../format.ts';
import { FileGraphView } from './diff.tsx';
import { ImpactPathMap, type ImpactPathSelection } from './impact.tsx';
import { RepositoryMap } from './repository-map.tsx';
import { Tabs } from './tabs.tsx';
import { Skeleton, MergeBanner } from './states.tsx';

export function LandedMap({
  repository,
  merge,
  inventory,
  head,
  selectedPath,
  onSelectPath,
  onSelectRepositoryPath = onSelectPath,
  impact,
  onSelectEdge,
}: {
  repository?: RepositorySummary;
  merge?: MergeRecord;
  inventory?: Loadable<MergeInventory>;
  /** Newest known revision, used to map the whole repository while no merge is selected. */
  head?: Loadable<string | undefined>;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
  /** Called when a changed file is picked in the Repository view. */
  onSelectRepositoryPath?: (path: string) => void;
  impact?: ImpactPathSelection;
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
  } else body = (
      <FileGraphView
        repository={repository}
        files={inventory.value.files}
        selectedPath={selectedPath}
        onSelectPath={onSelectPath}
      />
    );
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

  if (!impact && repository && !merge) {
    if (!head || head.state === 'loading') body = <Skeleton label="Reading the repository map…" rows={5} />;
    else if (head.state === 'ready' && head.value) {
      body = <WholeMap repository={repository} revision={head.value} selectedPath={selectedPath} onSelectPath={onSelectRepositoryPath} />;
    } else {
      body = (
        <div className="unavailable" role="status">
          <strong>{isPending(repository.status) ? 'Building the repository map' : 'Repository map unavailable'}</strong>
          <p>
            {isPending(repository.status)
              ? 'The map appears as soon as the first merged pull requests are recorded.'
              : 'The map needs at least one recorded merged pull request.'}
          </p>
        </div>
      );
    }
  }

  return (
    <section className="panel map-area" aria-labelledby="map-heading">
      <h1 id="map-heading">Map</h1>
      <p>{merge ? `Merge scope: PR #${merge.number}` : 'The whole repository. Select a merged PR in the Merged PRs tab to mark the files it landed.'}</p>
      {merge && <MergeBanner merge={merge} />}
      {body}
    </section>
  );
}

function WholeMap({
  repository,
  revision,
  selectedPath,
  onSelectPath,
}: {
  repository: RepositorySummary;
  revision: string;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
}) {
  const directory = useWorkspace((state) => state.mapDirectory);
  return (
    <RepositoryMap
      key={`${repository.id}:${revision}`}
      repository={repository}
      revision={revision}
      files={[]}
      directory={directory}
      onOpenDirectory={workspaceStore().getState().setMapDirectory}
      selectedPath={selectedPath}
      onSelectPath={onSelectPath}
    />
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
              revision={merge.landed}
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
