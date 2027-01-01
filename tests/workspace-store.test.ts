import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { readSelection, selectionAddress } from '../src/client/selection-url.ts';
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
  store.getState().closeDock();
  store.getState().startAdding();
  let navigations = 0;
  store.subscribe(() => ++navigations);
  store.getState().openFromStart('acme/app', 7);
  const opened = store.getState();
  strictEqual(navigations, 1);
  strictEqual(opened.leftTab, 'merges');
  strictEqual(opened.reportTab, 'impact');
  strictEqual(opened.dockOpen && !opened.dockClosed, true);
  strictEqual(opened.compactPane, 'map');
  strictEqual(opened.path, undefined);
  strictEqual(opened.adding, false);
  const impact = readSelection(selectionAddress(opened));
  deepStrictEqual(impact, { repository: 'acme/app', merge: 7, report: 'impact', path: undefined });
  strictEqual(createWorkspaceStore({ selection: impact }).getState().reportTab, 'impact');
  store.getState().openFile('src/order.ts');
  const diff = readSelection(selectionAddress(store.getState()));
  strictEqual(diff.report, 'diff');
  strictEqual(diff.path, 'src/order.ts');
  store.getState().applySelection(impact);
  strictEqual(store.getState().reportTab, 'impact');
  store.getState().applySelection(diff);
  strictEqual(store.getState().reportTab, 'diff');
  strictEqual(store.getState().merge, 7);
  store.getState().selectMerge(1);
  strictEqual(store.getState().reportTab, 'overview');
  strictEqual(store.getState().report, 'overview');
  store.getState().openFromStart('acme/app');
  strictEqual(store.getState().leftTab, 'explorer');
  strictEqual(store.getState().merge, undefined);
  strictEqual(store.getState().report, undefined);
});


test('a PR selected from history keeps its lookup on tab and file navigation but reopens by exact address', () => {
  const store = createWorkspaceStore({ selection: { repository: 'acme/app' } });
  const { getState } = store;
  getState().selectMerge(12);
  const overview = selectionAddress(getState());
  strictEqual(overview, '/r/acme/app/pull/12');
  getState().setReportTab('impact');
  const impact = selectionAddress(getState());
  strictEqual(impact, overview + '/impact');
  getState().setImpactSelection({ endpoint: 'validate' });
  getState().openFile('src/valid name.ts');
  const diff = selectionAddress(getState());
  const saved = readSelection(diff);
  strictEqual(saved.path, 'src/valid name.ts');
  strictEqual(saved.report, 'diff');
  strictEqual(getState().mergeLookup, 'history');
  getState().applySelection(readSelection(impact));
  strictEqual(getState().reportTab, 'impact');
  strictEqual(getState().path, undefined);
  strictEqual(getState().impactSelection?.endpoint, 'validate');
  strictEqual(getState().mergeLookup, 'history');
  getState().applySelection(saved);
  strictEqual(getState().reportTab, 'diff');
  strictEqual(getState().path, 'src/valid name.ts');
  strictEqual(getState().mergeLookup, 'history');
  const reload = createWorkspaceStore({ selection: saved }).getState();
  strictEqual(reload.mergeLookup, 'exact');
  strictEqual(reload.reportTab, 'diff');
  strictEqual(selectionAddress(reload), diff);
  getState().applySelection({ repository: 'acme/another', merge: 12, report: 'diff' });
  strictEqual(getState().mergeLookup, 'exact');
  strictEqual(getState().impactSelection, undefined);
});

test('navigation to the start page clears the address and going Back restores the requested PR and file', () => {
  const store = createWorkspaceStore({ selection: { repository: 'acme/app', merge: 7, report: 'diff', path: 'src/a.ts' } });
  const { getState } = store;
  const previous = selectionAddress(getState());
  getState().startAdding();
  strictEqual(getState().adding, true);
  strictEqual(selectionAddress(getState()), '/');
  strictEqual(getState().path, undefined);
  getState().applySelection(readSelection(previous));
  strictEqual(getState().adding, false);
  strictEqual(getState().merge, 7);
  strictEqual(getState().reportTab, 'diff');
  strictEqual(getState().path, 'src/a.ts');
  strictEqual(getState().mergeLookup, 'exact');
  getState().applySelection(readSelection('/'));
  strictEqual(selectionAddress(getState()), '/');
  strictEqual(getState().merge, undefined);
});

test('a pasted PR starts in Impact while an explicit shared or old PR address requests its exact PR and tab', () => {
  const store = createWorkspaceStore();
  store.getState().openFromStart('acme/app', 29);
  strictEqual(store.getState().mergeLookup, 'exact');
  strictEqual(store.getState().reportTab, 'impact');
  store.getState().applySelection({ repository: 'acme/app', merge: 11 });
  strictEqual(store.getState().mergeLookup, 'exact');
  strictEqual(store.getState().reportTab, 'overview');
  strictEqual(store.getState().report, 'overview');
  store.getState().applySelection(readSelection('?repository=acme%2Fapp&merge=9&report=diff&path=x.ts'));
  strictEqual(store.getState().merge, 9);
  strictEqual(store.getState().mergeLookup, 'exact');
  strictEqual(store.getState().reportTab, 'diff');
  strictEqual(store.getState().path, 'x.ts');
});


test('opening direct Impact evidence replaces prior expansion in one report transition', () => {
  const store = createWorkspaceStore({ selection: { repository: 'acme/app', merge: 7, path: 'src/a.ts' } });
  store.getState().setImpactSelection({ endpoint: 'old', dependent: 'another', edge: 1 });
  store.getState().setImpactExpansion({ endpoint: 'old', depth: 5 });
  store.getState().setCompactPane('chat');
  store.getState().closeDock();
  let transitions = 0;
  store.subscribe(() => ++transitions);
  store.getState().openImpactEndpoint('symbol:src/b.ts#helper');
  const opened = store.getState();
  strictEqual(transitions, 1);
  strictEqual(opened.repository, 'acme/app');
  strictEqual(opened.merge, 7);
  strictEqual(opened.path, 'src/a.ts');
  strictEqual(opened.report, 'impact');
  strictEqual(opened.reportTab, 'impact');
  strictEqual(opened.dockOpen && !opened.dockClosed, true);
  strictEqual(opened.compactPane, 'map');
  deepStrictEqual(opened.impactSelection, { endpoint: 'symbol:src/b.ts#helper' });
  strictEqual(opened.impactExpansion, undefined);
  strictEqual(selectionAddress(opened), '/r/acme/app/pull/7/impact?file=src%2Fa.ts');

  const branch = createWorkspaceStore({ selection: { repository: 'acme/app' } });
  let branchTransitions = 0;
  branch.subscribe(() => ++branchTransitions);
  branch.getState().openImpactEndpoint('symbol:src/b.ts#helper');
  strictEqual(branchTransitions, 0);
  strictEqual(branch.getState().impactSelection, undefined);
});
