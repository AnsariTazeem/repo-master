import type { MapCoverage } from './graph-3d.ts';
import type { RepositoryFileSample } from './repository-graph.ts';

export function coverageNotes(sample: RepositoryFileSample, coverage: MapCoverage): string[] {
  const notes: string[] = [];
  const counted = (n: number, one: string, many = one + 's') => n + ' ' + (n === 1 ? one : many);
  const range = (group: { shown: number; total: number }, what: string) => {
    if (group.shown !== group.total) notes.push(`Showing ${group.shown} of ${group.total} ${what}.`);
  };
  range(coverage.changed, 'changed files from the PR');
  range(coverage.dependents, 'other files with potential impact in the report');
  range(coverage.references, 'cross-file references in the report');
  range(coverage.context, 'other files collected from the branch');
  if (sample.fileLimitReached) notes.push(`The branch sample stops at ${counted(sample.files.length, 'file')}.`);
  if (sample.unvisitedDirectories) notes.push(`${counted(sample.unvisitedDirectories, 'folder')} not explored within the sample limit.`);
  if (sample.unreadDirectories) notes.push(`${counted(sample.unreadDirectories, 'folder')} could not be read.`);
  if (sample.omittedEntries) notes.push(`${counted(sample.omittedEntries, 'entry', 'entries')} not returned in the folder listings.`);
  return notes;
}
