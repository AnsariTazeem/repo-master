import {
  type MergeInventory,
  type MergeRecord,
  type RepositorySummary,
} from '../api.ts';
import { type Loadable } from '../hooks.ts';
import { FileGraphView } from './diff.tsx';
import { ImpactPathMap, type ImpactPathSelection } from './impact.tsx';

export function LandedMap({
  repository,
  merge,
  inventory,
  selectedPath,
  onSelectPath,
  impact,
  onSelectEdge,
}: {
  repository?: RepositorySummary;
  merge?: MergeRecord;
  inventory?: Loadable<MergeInventory>;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
  impact?: ImpactPathSelection;
  onSelectEdge: (index: number) => void;
}) {
  let body;
  if (impact) body = <ImpactPathMap selection={impact} onSelectEdge={onSelectEdge} />;
  else if (!repository || !merge || !inventory) body = null;
  else if (inventory.state === 'loading') body = <p role="status">Reading the changed paths…</p>;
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

  return (
    <section className="panel map-area" aria-labelledby="map-heading">
      <h1 id="map-heading">Map</h1>
      <p>{merge ? `Merge scope: PR #${merge.number}` : 'No merge selected.'}</p>
      {body}
    </section>
  );
}
