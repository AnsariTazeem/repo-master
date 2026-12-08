import { useEffect, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { ChevronDown, ChevronUp, FileText, MessageSquare, Moon, Network, Sun } from 'lucide-react';
import type { RepositorySummary } from '../api.ts';
import { waitingForGithub } from '../state-view.ts';
import { AddRepository } from './repository.tsx';
import {
  chooseTheme,
  clampDockHeight,
  dockHeightForKey,
  dockLimits,
  panes,
  themeStorageKey,
  toggleTheme,
  type Pane,
  type Theme,
} from '../workspace-layout.ts';

function storedTheme(): string | null {
  try {
    return window.localStorage.getItem(themeStorageKey);
  } catch {
    return null;
  }
}

/** Current theme, applied to the document and saved when the reader changes it. */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => chooseTheme(storedTheme(), window.matchMedia('(prefers-color-scheme: light)').matches));
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const toggle = () => {
    const next = toggleTheme(theme);
    setTheme(next);
    try {
      window.localStorage.setItem(themeStorageKey, next);
    } catch {
      // Storage can be blocked; the choice then lasts for this visit only.
    }
  };
  return [theme, toggle];
}

export function useViewportWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return width;
}

export function ThemeToggle({ theme, onToggle }: { theme: Theme; onToggle: () => void }) {
  const Icon = theme === 'dark' ? Sun : Moon;
  return (
    <button type="button" className="icon-button" onClick={onToggle} aria-label={`Switch to ${toggleTheme(theme)} theme`}>
      <Icon size={16} aria-hidden="true" />
    </button>
  );
}

export function ApiStatus({ state }: { state?: 'loading' | 'error' | 'ready' }) {
  const text = state === 'ready' ? 'API connected' : state === 'error' ? 'API unavailable' : 'Connecting to the API…';
  return (
    <span className={`api-status api-${state ?? 'loading'}`} role="status">
      <span className="api-dot" aria-hidden="true" />
      <span className="sr-only">{text}</span>
    </span>
  );
}

const paneIcons = { explorer: FileText, map: Network, chat: MessageSquare } as const;
const paneLabels: Record<Pane, string> = { explorer: 'Explorer', map: 'Map', chat: 'Chat' };

/** Bottom selector that shows one pane at a time on narrow screens. */
export function PaneSelector({ active, onChange }: { active: Pane; onChange: (pane: Pane) => void }) {
  return (
    <nav className="pane-selector" aria-label="Workspace panes">
      {panes.map((pane) => {
        const Icon = paneIcons[pane];
        return (
          <button key={pane} type="button" aria-pressed={active === pane} onClick={() => onChange(pane)}>
            <Icon size={16} aria-hidden="true" />
            {paneLabels[pane]}
          </button>
        );
      })}
    </nav>
  );
}

/** Drag handle and keyboard separator that sets the dock height. */
export function DockResizer({
  height,
  container,
  onChange,
}: {
  height: number;
  container: RefObject<HTMLElement | null>;
  onChange: (height: number) => void;
}) {
  const room = () => container.current?.clientHeight ?? 0;
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const bottom = container.current?.getBoundingClientRect().bottom ?? 0;
    const move = (moved: PointerEvent) => onChange(clampDockHeight(bottom - moved.clientY, room()));
    const stop = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', stop);
      target.removeEventListener('pointercancel', stop);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', stop);
    target.addEventListener('pointercancel', stop);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const next = dockHeightForKey(event.key, height, room());
    if (next === undefined) return;
    event.preventDefault();
    onChange(next);
  };
  return (
    <div
      className="dock-handle"
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize report"
      aria-valuemin={dockLimits.min}
      aria-valuenow={height}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
    />
  );
}

export function DockToggle({ open, controls, onToggle }: { open: boolean; controls: string; onToggle: () => void }) {
  const Icon = open ? ChevronDown : ChevronUp;
  return (
    <button
      type="button"
      className="dock-toggle icon-button"
      aria-expanded={open}
      aria-controls={controls}
      aria-label={open ? 'Collapse report' : 'Expand report'}
      onClick={onToggle}
    >
      <Icon size={16} aria-hidden="true" />
    </button>
  );
}

export function WorkspaceHeader({
  repositories,
  loaded,
  repository,
  health,
  theme,
  onTheme,
  onSelect,
  onAdded,
}: {
  repositories: RepositorySummary[];
  loaded?: 'loading' | 'error' | 'ready';
  repository?: RepositorySummary;
  health?: 'loading' | 'error' | 'ready';
  theme: Theme;
  onTheme: () => void;
  onSelect: (id: string) => void;
  onAdded: (id: string) => void;
}) {
  return (
    <header>
      <span className="brand">Repo Master</span>
      <span className="header-separator" aria-hidden="true">
        /
      </span>
      <label className="repository-picker">
        <span className="sr-only">Repository</span>
        <select value={repository?.id ?? ''} disabled={!repositories.length} onChange={(event) => onSelect(event.target.value)}>
          {!repositories.length && <option value="">{loaded === 'error' ? 'Unavailable' : 'Loading…'}</option>}
          {repositories.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.id} · {candidate.defaultBranch}
              {candidate.status === 'ready' ? '' : ` · ${(candidate.status === 'queued' && waitingForGithub(candidate.failureReason)) || candidate.status}`}
            </option>
          ))}
        </select>
      </label>
      <AddRepository repositories={repositories} onAdded={onAdded} />
      <span className="header-spacer" />
      <ApiStatus state={health} />
      <ThemeToggle theme={theme} onToggle={onTheme} />
    </header>
  );
}
