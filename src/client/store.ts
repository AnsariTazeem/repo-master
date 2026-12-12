import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import type { ImpactSelection } from './impact-graph.ts';
import { defaultFilters, defaultHops, hopChoices, type FilterKey, type MapFilters, type SceneView } from './map-scene.ts';
import { chooseTheme, clampDockHeight, dockLimits, isPane, themeStorageKey, toggleTheme, type Pane, type Theme } from './workspace-layout.ts';

export const panesStorageKey = 'repo-master-panes';

export type LeftTab = 'explorer' | 'merges';
export type ReportTab = 'overview' | 'impact' | 'diff';
export type MapView = 'graph' | 'path' | 'changes' | 'repository';
export type ExplorerMode = 'changed' | 'all';

/** What the address carries: the repository, the merged PR and the landed file. */
export interface Selection {
  repository?: string;
  merge?: number;
  path?: string;
}

export interface ImpactExpansion {
  endpoint: string;
  depth: number;
}

export interface WorkspaceState extends Selection {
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
  /** Flat or turning view of the graph scene. */
  sceneView: SceneView;
  filters: MapFilters;
  /** Package folder or file the scene is focused on. */
  focus?: string;
  hops: number;
  /** Packages whose files are drawn in the scene. */
  expandedPackages: string[];
  /** Folder or file whose merges the Merged PRs list is narrowed to. */
  mergeFocus?: string;
  /** A node the map should focus, set from the Impact report; the counter lets the same node be focused again. */
  mapFocus?: { path: string; count: number };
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
  selectMerge(number: number | undefined): void;
  /** Leaves the selected merged PR: clears the PR, its file and its report state, so the default branch head is shown. */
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
  setSceneView(view: SceneView): void;
  toggleFilter(key: FilterKey): void;
  /** Focuses a package or file on the map, or clears the focus. */
  setFocus(path: string | undefined): void;
  setHops(hops: number): void;
  togglePackage(path: string): void;
  /** Opens the Merged PRs list narrowed to merges that touch `path`. */
  showMergesFor(path: string): void;
  clearMergeFocus(): void;
  /** Focuses a file on the map without opening its Diff. */
  focusOnMap(path: string): void;
  setExplorerMode(mode: ExplorerMode): void;
  setExplorerQuery(query: string): void;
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
const clearedForMerge = { path: undefined, impactSelection: undefined, impactExpansion: undefined, mapDirectory: '', mapFocus: undefined } as const;
const clearedForRepository = { focus: undefined, mergeFocus: undefined, expandedPackages: [] as string[], hops: defaultHops } as const;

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
      branch: '',
      leftTab: 'explorer',
      reportTab: 'overview',
      dockOpen: true,
      dockClosed: false,
      dockHeight: dockLimits.defaultHeight,
      leftOpen: panes.left,
      rightOpen: panes.right,
      compactPane: 'map',
      mapView: 'graph',
      mapDirectory: '',
      sceneView: '3d',
      filters: defaultFilters,
      hops: defaultHops,
      expandedPackages: [],
      explorerMode: 'changed',
      explorerQuery: '',
      theme: chooseTheme(read(storage, themeStorageKey), prefersLight),
      adding: false,

      selectRepository: (id) => {
        if (id === get().repository) return set({ adding: false });
        set({ repository: id, merge: undefined, ...clearedForMerge, ...clearedForRepository, reportTab: 'overview', adding: false });
      },
      selectMerge: (number) => {
        if (number === get().merge) return;
        set({
          merge: number,
          ...clearedForMerge,
          ...(number ? { reportTab: 'overview', dockOpen: true, dockClosed: false, compactPane: 'map' } : {}),
        });
      },
      backToRepository: () => {
        if (get().merge === undefined) return;
        set({ merge: undefined, ...clearedForMerge, reportTab: 'overview', explorerQuery: '' });
      },
      selectPath: (path) => set({ path }),
      openFile: (path) => set({ path, reportTab: 'diff', dockOpen: true, dockClosed: false, compactPane: 'map' }),
      applySelection: (next) => {
        const current = get();
        const mergeChanged = next.merge !== current.merge;
        set({
          repository: next.repository,
          merge: next.merge,
          path: next.merge ? next.path : undefined,
          ...(next.repository !== current.repository || mergeChanged
            ? { impactSelection: undefined, impactExpansion: undefined, mapDirectory: '', mapFocus: undefined }
            : {}),
          ...(next.repository !== current.repository ? clearedForRepository : {}),
          ...(next.merge && mergeChanged ? { dockClosed: false } : {}),
          adding: false,
        });
      },
      setBranch: (branch) => set({ branch }),
      setLeftTab: (leftTab) => set({ leftTab }),
      setReportTab: (reportTab) => set({ reportTab, dockOpen: true, dockClosed: false }),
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
      setSceneView: (sceneView) => set({ sceneView: sceneView === '2d' ? '2d' : '3d' }),
      toggleFilter: (key) => set({ filters: { ...get().filters, [key]: !get().filters[key] } }),
      setFocus: (focus) => set({ focus, hops: focus === get().focus ? get().hops : defaultHops }),
      setHops: (hops) => set({ hops: hopChoices.includes(hops as (typeof hopChoices)[number]) ? hops : defaultHops }),
      togglePackage: (path) => {
        const open = get().expandedPackages;
        set({ expandedPackages: open.includes(path) ? open.filter((item) => item !== path) : [...open, path] });
      },
      showMergesFor: (mergeFocus) => set({ mergeFocus, leftTab: 'merges', leftOpen: true, compactPane: 'explorer' }),
      clearMergeFocus: () => set({ mergeFocus: undefined }),
      focusOnMap: (path) =>
        set({ mapFocus: { path, count: (get().mapFocus?.count ?? 0) + 1 }, focus: path, hops: path === get().focus ? get().hops : defaultHops }),
      setExplorerMode: (explorerMode) => set({ explorerMode }),
      setExplorerQuery: (explorerQuery) => set({ explorerQuery }),
      setImpactSelection: (impactSelection) => set({ impactSelection }),
      setImpactExpansion: (impactExpansion) => set({ impactExpansion }),
      toggleTheme: () => {
        const theme = toggleTheme(get().theme);
        set({ theme });
        write(storage, themeStorageKey, theme);
      },
      startAdding: () => set({ adding: true }),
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
