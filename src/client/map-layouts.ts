export type MapLayout = 'refined' | 'folders';
export type WorkspaceMapLayout = MapLayout;

export const workspaceMapLayouts = [
  { id: 'refined', label: 'Spatial', short: 'Spatial', hint: 'Files sit near their top-level folder.' },
  { id: 'folders', label: 'Folder Atlas', short: 'Atlas', hint: 'Each region is a folder. In 3D, height shows nesting depth.' },
] as const;

function workspaceLayout(value: string | null): WorkspaceMapLayout | undefined {
  if (value === 'atlas' || value === 'folders') return 'folders';
  if (value === 'spatial' || value === 'refined' || value === 'branches' || value === 'contours' || value === 'reference') return 'refined';
  return undefined;
}

export function requestedMapLayout(search: string): WorkspaceMapLayout | undefined {
  return workspaceLayout(new URLSearchParams(search).get('map'));
}

/** Per-tab layout choice, shared across PRs. Explicit links take precedence.
 * Retain the storage key so existing bookmarks and preferences still work. */
export function mapLayoutPreference(search: string, store?: Pick<Storage,'getItem'|'setItem'>) {
  const key = 'repo-master:map-comparison-layout';
  const fromLink = requestedMapLayout(search);
  let current: WorkspaceMapLayout = 'refined';
  try {
    current = workspaceLayout(store?.getItem(key) ?? null) ?? current;
  } catch { /* In-memory state still works with browser storage disabled. */ }
  const select = (layout: WorkspaceMapLayout) => {
    current = layout;
    try { store?.setItem(key, layout); } catch { /* In-memory state is enough. */ }
  };
  if (fromLink) select(fromLink);
  return { get: () => current, select };
}
