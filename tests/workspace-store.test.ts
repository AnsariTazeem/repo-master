import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { readSelection, sameSelection, selectionSearch } from '../src/client/selection-url.ts';
import { createWorkspaceStore, panesStorageKey, readPanes, type KeyValueStorage } from '../src/client/store.ts';

const memory = (initial: Record<string, string> = {}): KeyValueStorage & { values: Record<string, string> } => {
  const values = { ...initial };
  return { values, getItem: (key) => values[key] ?? null, setItem: (key, value) => void (values[key] = value) };
};

test('selecting a merge resets the path and the impact selection and opens the report on Overview', () => {
  const store = createWorkspaceStore({ selection: { repository: 'acme/app', merge: 1, path: 'a.ts' } });
  const { getState } = store;
  getState().setReportTab('diff');
  getState().setReviewSurface('map');
  getState().setImpactSelection({ endpoint: 'GET /a' });
  getState().setImpactExpansion({ endpoint: 'GET /a', depth: 5 });
  getState().setMapDirectory('src');
  getState().setCompactPane('explorer');
  getState().selectMerge(2);
  const state = getState();
  strictEqual(state.merge, 2);
  strictEqual(state.path, undefined);
  strictEqual(state.impactSelection, undefined);
  strictEqual(state.impactExpansion, undefined);
  strictEqual(state.mapDirectory, '');
  strictEqual(state.reportTab, 'overview');
  strictEqual(state.reviewSurface, 'report');
  strictEqual(state.compactPane, 'map');
});

test('selecting the merge that is already selected keeps the file', () => {
  const store = createWorkspaceStore({ selection: { repository: 'acme/app', merge: 1, path: 'a.ts' } });
  store.getState().selectMerge(1);
  strictEqual(store.getState().path, 'a.ts');
});

test('switching repository resets the merge, path and report', () => {
  const store = createWorkspaceStore({ selection: { repository: 'acme/app', merge: 1, path: 'a.ts' } });
  store.getState().startAdding();
  store.getState().selectRepository('acme/other');
  const state = store.getState();
  strictEqual(state.repository, 'acme/other');
  strictEqual(state.merge, undefined);
  strictEqual(state.path, undefined);
  strictEqual(state.adding, false);
});

test('choosing the same repository again keeps the merge', () => {
  const store = createWorkspaceStore({ selection: { repository: 'acme/app', merge: 1 } });
  store.getState().selectRepository('acme/app');
  strictEqual(store.getState().merge, 1);
});

test('opening a file selects it in the Diff report', () => {
  const store = createWorkspaceStore({ selection: { repository: 'acme/app', merge: 1 } });
  store.getState().setReviewSurface('map');
  store.getState().openFile('src/a.ts');
  const state = store.getState();
  strictEqual(state.path, 'src/a.ts');
  strictEqual(state.reportTab, 'diff');
  strictEqual(state.reviewSurface, 'report');
});

test('exploring the map and returning preserves the selected report, path and evidence', () => {
  const store = createWorkspaceStore({ selection: { repository: 'acme/app', merge: 1, path: 'a.ts', report: 'impact' } });
  store.getState().setImpactSelection({ endpoint: 'changed' });
  store.getState().focusOnMap('a.ts');
  strictEqual(store.getState().reviewSurface, 'map');
  store.getState().setReviewSurface('report');
  strictEqual(store.getState().reportTab, 'impact');
  strictEqual(store.getState().path, 'a.ts');
  strictEqual(store.getState().impactSelection?.endpoint, 'changed');
});

test('pane toggles are remembered in storage and restored', () => {
  const storage = memory();
  const store = createWorkspaceStore({ storage });
  strictEqual(store.getState().leftOpen, true);
  store.getState().toggleLeft();
  store.getState().toggleRight();
  strictEqual(store.getState().leftOpen, false);
  strictEqual(store.getState().rightOpen, false);
  deepStrictEqual(JSON.parse(storage.values[panesStorageKey]), { left: false, right: false });
  store.getState().setLeftOpen(true);
  const restored = createWorkspaceStore({ storage });
  strictEqual(restored.getState().leftOpen, true);
  strictEqual(restored.getState().rightOpen, false);
});

test('unreadable saved panes fall back to open', () => {
  deepStrictEqual(readPanes('not json'), { left: true, right: true });
  deepStrictEqual(readPanes(null), { left: true, right: true });
  deepStrictEqual(readPanes('{"left":false}'), { left: false, right: true });
});

test('the theme comes from storage, then the system preference, and toggling saves it', () => {
  const storage = memory({ 'repo-master-theme': 'light' });
  const store = createWorkspaceStore({ storage });
  strictEqual(store.getState().theme, 'light');
  store.getState().toggleTheme();
  strictEqual(storage.values['repo-master-theme'], 'dark');
  strictEqual(createWorkspaceStore({ prefersLight: true }).getState().theme, 'light');
});

test('applying an address selection keeps panes and map choices', () => {
  const store = createWorkspaceStore();
  store.getState().setLeftOpen(false);
  store.getState().setMapView('repository');
  store.getState().applySelection({ repository: 'acme/app', merge: 5, path: 'x.ts' });
  const state = store.getState();
  strictEqual(state.path, 'x.ts');
  strictEqual(state.leftOpen, false);
  strictEqual(state.mapView, 'repository');
  store.getState().applySelection({ repository: 'acme/app' });
  strictEqual(store.getState().merge, undefined);
  strictEqual(store.getState().path, undefined);
});

test('the address round-trips the repository, merge and path', () => {
  const selection = { repository: 'acme/app', merge: 12, path: 'src/a b.ts' };
  deepStrictEqual(readSelection(selectionSearch(selection)), selection);
  strictEqual(selectionSearch({ repository: 'acme/app', path: 'a.ts' }), '?repository=acme%2Fapp');
  strictEqual(selectionSearch({}), '');
  deepStrictEqual(readSelection('?repository=acme/app&merge=0&path=a.ts'), { repository: 'acme/app', merge: undefined, path: undefined });
  strictEqual(sameSelection({ repository: 'a/b' }, { repository: 'a/b', path: 'x' }), true);
});

test('going back to the repository clears the merge, its file and its report state', () => {
  const store = createWorkspaceStore({ selection: { repository: 'acme/app', merge: 3, path: 'a.ts' } });
  store.getState().setReportTab('impact');
  store.getState().setExplorerQuery('src');
  store.getState().setImpactSelection({ endpoint: 'GET /a' });
  store.getState().backToRepository();
  const state = store.getState();
  strictEqual(state.repository, 'acme/app');
  strictEqual(state.merge, undefined);
  strictEqual(state.path, undefined);
  strictEqual(state.impactSelection, undefined);
  strictEqual(state.reportTab, 'overview');
  strictEqual(state.explorerQuery, '');
});

test('a cited file is tracked for the map and can be cleared', () => {
  const store = createWorkspaceStore({ selection: { repository: 'r' } });
  store.getState().setCitedPath('src/a.ts');
  strictEqual(store.getState().citedPath, 'src/a.ts');
  store.getState().setCitedPath(undefined);
  strictEqual(store.getState().citedPath, undefined);
});

test('opening a PR URL selects one exact merge and its Impact report in a single navigation', () => {
  const store = createWorkspaceStore({ selection: { repository: 'other/repo', merge: 12, path: 'old.ts' } });
  store.getState().setCompactPane('chat');
  store.getState().setReviewSurface('map');
  store.getState().startAdding();
  let navigations = 0;
  store.subscribe(() => ++navigations);
  store.getState().openFromStart('acme/app', 7);
  const opened = store.getState();
  strictEqual(navigations, 1);
  strictEqual(opened.leftTab, 'merges');
  strictEqual(opened.reportTab, 'impact');
  strictEqual(opened.reviewSurface, 'report');
  strictEqual(opened.compactPane, 'map');
  strictEqual(opened.path, undefined);
  strictEqual(opened.adding, false);
  const impact = readSelection(selectionSearch(opened));
  deepStrictEqual(impact, { repository: 'acme/app', merge: 7, report: 'impact', path: undefined });
  strictEqual(createWorkspaceStore({ selection: impact }).getState().reportTab, 'impact');
  store.getState().openFile('src/order.ts');
  const diff = readSelection(selectionSearch(store.getState()));
  strictEqual(diff.report, 'diff');
  strictEqual(diff.path, 'src/order.ts');
  store.getState().applySelection(impact);
  strictEqual(store.getState().reportTab, 'impact');
  store.getState().applySelection(diff);
  strictEqual(store.getState().reportTab, 'diff');
  strictEqual(store.getState().merge, 7);
  store.getState().selectMerge(1);
  strictEqual(store.getState().reportTab, 'overview');
  strictEqual(store.getState().report, undefined);
  store.getState().openFromStart('acme/app');
  strictEqual(store.getState().leftTab, 'explorer');
  strictEqual(store.getState().merge, undefined);
  strictEqual(store.getState().report, undefined);
});

test('direct addresses drop unsafe numbers and unrecognized reports', () => {
  const invalid = readSelection('?repository=a/b&merge=9007199254740992&report=impact');
  strictEqual(invalid.merge, undefined);
  strictEqual(invalid.report, undefined);
  strictEqual(readSelection('?repository=a/b&merge=8&report=something').report, undefined);
});
