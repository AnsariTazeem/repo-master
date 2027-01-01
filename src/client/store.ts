import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import type { ImpactSelection } from './impact-graph.ts';
import { chooseTheme, clampDockHeight, dockLimits, isPane, themeStorageKey, toggleTheme, type Pane, type Theme } from './workspace-layout.ts';

export const panesStorageKey = 'repo-master-panes';

export type LeftTab = 'explorer' | 'merges';
export type ReportTab = 'overview' | 'impact' | 'diff';
export type MapView = 'changes' | 'repository';
export type ExplorerMode = 'changed' | 'all';

/** What the address carries: the repository, the merged PR and the landed file. */
export interface Selection {
  repository?: string;
  merge?: number;
  path?: string;
  /** The active report for a selected PR; an unspecified report opens Overview. */
  report?: ReportTab;
}

export interface ImpactExpansion {
  endpoint: string;
  depth: number;
}

export interface WorkspaceState extends Selection {
  /** Sidebar rows are known history entries. An address or a pasted PR must resolve its exact record. */
  mergeLookup: 'history' | 'exact';
  /** Branch typed on the start page; empty means the repository default branch. */
  branch: string;
  leftTab: LeftTab;
  reportTab: ReportTab;
  /** The dock shows its report when open and only its tab bar when collapsed. */
  dockOpen: boolean;
  /** A closed dock is hidden until a merged PR is selected again or the reader reopens it. */
  dockClosed: boolean;
  dockHeight: number;
  leftOpen: boolean;
  rightOpen: boolean;
  /** The pane shown on narrow screens, where one pane is visible at a time. */
  compactPane: Pane;
  mapView: MapView;
  mapDirectory: string;
  /** A node the map should focus, set from the Impact report; the counter lets the same node be focused again. */
  mapFocus?: { path: string; count: number };
  /** File whose source chip is under the pointer in the chat; the map rings its node. */
  citedPath?: string;
  explorerMode: ExplorerMode;
  explorerQuery: string;
  impactSelection?: ImpactSelection;
  impactExpansion?: ImpactExpansion;
  theme: Theme;
  /** True while the start page is shown although repositories exist. */
  adding: boolean;
}

export interface WorkspaceActions {
  selectRepository(id: string | undefined): void;
  /** Opens a repository or an exact PR from the home input in one history entry. */
  openFromStart(id: string, pullNumber?: number): void;
  selectMerge(number: number | undefined): void;
  /** Leaves the selected merged PR: clears the PR, its file and report state, so the recorded repository revision is shown. */
  backToRepository(): void;
  selectPath(path: string | undefined): void;
  /** Opens a landed file in the Diff report. */
  openFile(path: string): void;
  /** Replaces the selection from the address without touching the rest of the workspace. */
  applySelection(selection: Selection): void;
  setBranch(branch: string): void;
  setLeftTab(tab: LeftTab): void;
  setReportTab(tab: ReportTab): void;
  toggleDock(): void;
  closeDock(): void;
  openDock(): void;
  setDockHeight(height: number, available: number): void;
  setLeftOpen(open: boolean): void;
  setRightOpen(open: boolean): void;
  toggleLeft(): void;
  toggleRight(): void;
  setCompactPane(pane: Pane): void;
  setMapView(view: MapView): void;
  setMapDirectory(directory: string): void;
  /** Focuses a file on the map without opening its Diff. */
  focusOnMap(path: string): void;
  setCitedPath(path: string | undefined): void;
  setExplorerMode(mode: ExplorerMode): void;
  setExplorerQuery(query: string): void;
  /** Opens the direct evidence of an already-resolved endpoint in the current PR. */
  openImpactEndpoint(endpoint: string): void;
  setImpactSelection(selection: ImpactSelection | undefined): void;
  setImpactExpansion(expansion: ImpactExpansion | undefined): void;
  toggleTheme(): void;
  startAdding(): void;
  stopAdding(): void;
}

export type WorkspaceStore = WorkspaceState & WorkspaceActions;

export type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'>;

export interface StoreOptions {
  selection?: Selection;
  storage?: KeyValueStorage;
  prefersLight?: boolean;
}

const read = (storage: KeyValueStorage | undefined, key: string): string | null => {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
};

const write = (storage: KeyValueStorage | undefined, key: string, value: string) => {
  try {
    storage?.setItem(key, value);
  } catch {
    // Storage can be blocked; the choice then lasts for this visit only.
  }
};

/** Saved pane state; panes default to open. */
export function readPanes(saved: string | null): { left: boolean; right: boolean } {
  try {
    const value = saved ? (JSON.parse(saved) as { left?: unknown; right?: unknown }) : {};
    return { left: value.left !== false, right: value.right !== false };
  } catch {
    return { left: true, right: true };
  }
}

/** Selection fields cleared whenever the merge or repository changes. */
const clearedForMerge = { path: undefined, citedPath: undefined, impactSelection: undefined, impactExpansion: undefined, mapDirectory: '', mapFocus: undefined } as const;

export function createWorkspaceStore({ selection = {}, storage, prefersLight = false }: StoreOptions = {}) {
  const panes = readPanes(read(storage, panesStorageKey));
  const savePanes = (left: boolean, right: boolean) => write(storage, panesStorageKey, JSON.stringify({ left, right }));

  return createStore<WorkspaceStore>()((set, get) => {
    const setPanes = (left: boolean, right: boolean) => {
      set({ leftOpen: left, rightOpen: right });
      savePanes(left, right);
    };
    return {
      repository: selection.repository,
      merge: selection.merge,
      path: selection.merge ? selection.path : undefined,
      report: selection.merge ? selection.report ?? 'overview' : undefined,
      mergeLookup: 'exact',
      branch: '',
      leftTab: selection.merge ? 'merges' : 'explorer',
      reportTab: selection.merge ? selection.report ?? 'overview' : 'overview',
      dockOpen: true,
      dockClosed: false,
      dockHeight: dockLimits.defaultHeight,
      leftOpen: panes.left,
      rightOpen: panes.right,
      compactPane: 'map',
      mapView: 'changes',
      mapDirectory: '',
      explorerMode: 'changed',
      explorerQuery: '',
      theme: chooseTheme(read(storage, themeStorageKey), prefersLight),
      adding: false,

      selectRepository: (id) => {
        if (id === get().repository) return set({ adding: false });
        set({ repository: id, merge: undefined, mergeLookup: 'exact', ...clearedForMerge, report: undefined, reportTab: 'overview', leftTab: 'explorer', adding: false });
      },
      openFromStart: (id, pullNumber) => set({
        repository: id, merge: pullNumber, mergeLookup: 'exact', ...clearedForMerge,
        leftTab: pullNumber ? 'merges' : 'explorer', report: pullNumber ? 'impact' : undefined,
        reportTab: pullNumber ? 'impact' : 'overview', dockOpen: true, dockClosed: false,
        compactPane: 'map', mapView: 'changes', adding: false,
      }),
      selectMerge: (number) => {
        if (number === get().merge) return;
        set({
          merge: number, mergeLookup: number ? 'history' : 'exact', report: number ? 'overview' : undefined, reportTab: 'overview',
          ...clearedForMerge,
          ...(number ? { dockOpen: true, dockClosed: false, compactPane: 'map' } : {}),
        });
      },
      backToRepository: () => {
        if (get().merge === undefined) return;
        set({ merge: undefined, mergeLookup: 'exact', ...clearedForMerge, report: undefined, reportTab: 'overview', explorerQuery: '' });
      },
      selectPath: (path) => set({ path }),
      openFile: (path) => set(get().merge
        ? { path, report: 'diff', reportTab: 'diff', dockOpen: true, dockClosed: false, compactPane: 'map' }
        : { path }),
      applySelection: (next) => {
        const current = get();
        const scopeChanged = next.repository?.toLowerCase() !== current.repository?.toLowerCase() || next.merge !== current.merge;
        const report = next.merge ? next.report ?? 'overview' : undefined;
        set({
          ...(scopeChanged ? clearedForMerge : {}),
          repository: next.repository,
          merge: next.merge,
          // A tab/file address within the same PR must not restart its record or view request.
          mergeLookup: scopeChanged ? 'exact' : current.mergeLookup,
          report,
          reportTab: report ?? 'overview',
          path: next.merge ? next.path : undefined,
          ...(scopeChanged ? { leftTab: next.merge ? 'merges' : 'explorer' } : {}),
          ...(next.merge ? { dockOpen: true, dockClosed: false, compactPane: 'map' } : {}),
          adding: false,
        });
      },
      setBranch: (branch) => set({ branch }),
      setLeftTab: (leftTab) => set({ leftTab }),
      setReportTab: (reportTab) => {
        if (get().merge) set({ reportTab, report: reportTab, dockOpen: true, dockClosed: false });
      },
      toggleDock: () => set({ dockOpen: !get().dockOpen }),
      closeDock: () => set({ dockClosed: true }),
      openDock: () => set({ dockClosed: false, dockOpen: true }),
      setDockHeight: (height, available) => set({ dockHeight: clampDockHeight(height, available) }),
      setLeftOpen: (open) => setPanes(open, get().rightOpen),
      setRightOpen: (open) => setPanes(get().leftOpen, open),
      toggleLeft: () => setPanes(!get().leftOpen, get().rightOpen),
      toggleRight: () => setPanes(get().leftOpen, !get().rightOpen),
      setCompactPane: (pane) => set({ compactPane: isPane(pane) ? pane : 'map' }),
      setMapView: (mapView) => set({ mapView }),
      setMapDirectory: (mapDirectory) => set({ mapDirectory }),
      setCitedPath: (citedPath) => set({ citedPath }),
      focusOnMap: (path) => set({ mapFocus: { path, count: (get().mapFocus?.count ?? 0) + 1 } }),
      setExplorerMode: (explorerMode) => set({ explorerMode }),
      setExplorerQuery: (explorerQuery) => set({ explorerQuery }),
      openImpactEndpoint: (endpoint) => {
        if (get().merge) set({ impactSelection: { endpoint }, impactExpansion: undefined, report: 'impact', reportTab: 'impact', dockOpen: true, dockClosed: false, compactPane: 'map' });
      },
      setImpactSelection: (impactSelection) => set({ impactSelection }),
      setImpactExpansion: (impactExpansion) => set({ impactExpansion }),
      toggleTheme: () => {
        const theme = toggleTheme(get().theme);
        set({ theme });
        write(storage, themeStorageKey, theme);
      },
      // Home is a real navigation: refresh and Back should agree with what is on screen.
      startAdding: () => set({
        repository: undefined, merge: undefined, ...clearedForMerge, report: undefined, reportTab: 'overview',
        mergeLookup: 'exact', leftTab: 'explorer', adding: true,
      }),
      stopAdding: () => set({ adding: false }),
    };
  });
}

const browserStorage = (): KeyValueStorage | undefined => {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
};

/** The workspace store of the running page, created on first use. */
let shared: ReturnType<typeof createWorkspaceStore> | undefined;
export function workspaceStore(initial: Selection = {}) {
  shared ??= createWorkspaceStore({
    selection: initial,
    storage: browserStorage(),
    prefersLight: window.matchMedia('(prefers-color-scheme: light)').matches,
  });
  return shared;
}

export const useWorkspace = <T>(selector: (state: WorkspaceStore) => T): T => useStore(workspaceStore(), selector);
