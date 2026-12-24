import type { MapCoverage } from '../graph-3d.ts';
import type { RepositoryFileSample } from '../repository-graph.ts';
import './map-coverage.css';

import { coverageNotes } from '../map-coverage.ts';

/** Keep actual report limits visible without confusing them with filters the user has set. */
export function MapCoverageNote({ sample, coverage }: { sample: RepositoryFileSample; coverage: MapCoverage }) {
  const notes = coverageNotes(sample, coverage);
  return <section className="map-coverage-note" aria-label="Map coverage">
    <strong>Map coverage</strong>
    {notes.length ? <>
      <ul>{notes.map(note => <li key={note}>{note}</li>)}</ul>
      <p>Counts are before display filters. {coverage.changed.total ? 'Diff lists the PR’s changed files. Impact shows the available evidence.' : 'Use Explorer to browse beyond this sample.'}</p>
    </> : <p>No files or references were omitted from the available map inputs. Display filters may hide items.</p>}
  </section>;
}
