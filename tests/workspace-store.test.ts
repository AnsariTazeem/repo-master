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
  getState().closeDock();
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
  strictEqual(state.dockOpen, true);
  strictEqual(state.dockClosed, false);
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
  store.getState().closeDock();
  store.getState().openFile('src/a.ts');
  const state = store.getState();
  strictEqual(state.path, 'src/a.ts');
  strictEqual(state.reportTab, 'diff');
  strictEqual(state.dockClosed, false);
});

test('the dock collapses, closes and reopens', () => {
  const store = createWorkspaceStore();
  store.getState().toggleDock();
  strictEqual(store.getState().dockOpen, false);
  store.getState().closeDock();
  strictEqual(store.getState().dockClosed, true);
  store.getState().openDock();
  strictEqual(store.getState().dockClosed, false);
  strictEqual(store.getState().dockOpen, true);
  store.getState().setDockHeight(10_000, 600);
  strictEqual(store.getState().dockHeight, 504);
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

test('map scene state: view, filters, focus, hops and merge focus', () => {
  const store = createWorkspaceStore({ selection: { repository: 'acme/app' } });
  const { getState } = store;
  strictEqual(getState().sceneView, '3d');
  strictEqual(getState().mapView, 'graph');
  getState().setSceneView('2d');
  strictEqual(getState().sceneView, '2d');
  getState().toggleFilter('imports');
  strictEqual(getState().filters.imports, false);
  strictEqual(getState().filters.calls, true);
  getState().setFocus('packages/session');
  getState().setHops(4);
  strictEqual(getState().hops, 4);
  getState().setHops(9);
  strictEqual(getState().hops, 2);
  getState().setHops(3);
  getState().setFocus('packages/transport');
  strictEqual(getState().hops, 2);
  getState().togglePackage('packages/session');
  deepStrictEqual(getState().expandedPackages, ['packages/session']);
  getState().togglePackage('packages/session');
  deepStrictEqual(getState().expandedPackages, []);
  getState().showMergesFor('packages/transport');
  strictEqual(getState().leftTab, 'merges');
  strictEqual(getState().mergeFocus, 'packages/transport');
  getState().selectRepository('acme/other');
  strictEqual(getState().focus, undefined);
  strictEqual(getState().mergeFocus, undefined);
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
