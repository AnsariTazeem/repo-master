export type Theme = 'dark' | 'light';
export const themeStorageKey = 'repo-master-theme';

const isTheme = (value: unknown): value is Theme => value === 'dark' || value === 'light';

/** The saved theme when valid, else the system preference, else dark. */
export function chooseTheme(saved: string | null | undefined, prefersLight: boolean): Theme {
  if (isTheme(saved)) return saved;
  return prefersLight ? 'light' : 'dark';
}

export const toggleTheme = (theme: Theme): Theme => (theme === 'dark' ? 'light' : 'dark');

export const dockLimits = { min: 120, defaultHeight: 320, keyboardStep: 24 } as const;

/** Keeps the dock between its minimum and the room the centre pane has left for the map. */
export function clampDockHeight(height: number, available: number): number {
  const max = Math.max(dockLimits.min, available - 96);
  const value = Number.isFinite(height) ? height : dockLimits.defaultHeight;
  return Math.round(Math.min(Math.max(value, dockLimits.min), max));
}

/** Dock height after a resize-handle key press; undefined for other keys. */
export function dockHeightForKey(key: string, height: number, available: number): number | undefined {
  const step = dockLimits.keyboardStep;
  if (key === 'ArrowUp') return clampDockHeight(height + step, available);
  if (key === 'ArrowDown') return clampDockHeight(height - step, available);
  if (key === 'Home') return clampDockHeight(dockLimits.min, available);
  if (key === 'End') return clampDockHeight(Number.MAX_SAFE_INTEGER, available);
  return undefined;
}

export const panes = ['explorer', 'map', 'chat'] as const;
export type Pane = (typeof panes)[number];
export const compactBreakpoint = 1100;

export const isPane = (value: unknown): value is Pane => panes.includes(value as Pane);

/** Pane to show: the chosen one on compact screens; every pane is visible on wide screens. */
export const visiblePane = (chosen: unknown, width: number): Pane | 'all' =>
  width >= compactBreakpoint ? 'all' : isPane(chosen) ? chosen : 'map';
