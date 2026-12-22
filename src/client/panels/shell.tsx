import { useEffect, useState } from 'react';
import { FileText, MessageSquare, Moon, Network, PanelLeft, PanelRight, Sun } from 'lucide-react';
import type { RepositorySummary } from '../api.ts';
import { waitingForGithub } from '../state-view.ts';
import { useWorkspace, workspaceStore } from '../store.ts';
import {
  panes,
  toggleTheme,
  type Pane,
  type Theme,
} from '../workspace-layout.ts';

/** Applies the stored theme to the document. */
export function useThemeEffect(): Theme {
  const theme = useWorkspace((state) => state.theme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  return theme;
}

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

/** `[` toggles the left pane, `]` the right pane and Escape leaves the selected merge, except while typing or when a popover already used the key. */
export function usePaneShortcuts() {
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || isTyping(event.target)) return;
      const { toggleLeft, toggleRight, backToRepository } = workspaceStore().getState();
      if (event.key === '[') toggleLeft();
      else if (event.key === ']') toggleRight();
      else if (event.key === 'Escape') backToRepository();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}

/** Icon button that collapses or expands one side pane. */
export function PaneToggle({ side, open, controls, onToggle }: { side: 'left' | 'right'; open: boolean; controls: string; onToggle: () => void }) {
  const Icon = side === 'left' ? PanelLeft : PanelRight;
  const name = side === 'left' ? 'navigation' : 'chat';
  return (
    <button
      type="button"
      className="icon-button pane-toggle"
      aria-expanded={open}
      aria-controls={controls}
      aria-keyshortcuts={side === 'left' ? '[' : ']'}
      aria-label={`${open ? 'Collapse' : 'Expand'} ${name} pane`}
      title={`${open ? 'Collapse' : 'Expand'} ${name} pane (${side === 'left' ? '[' : ']'})`}
      onClick={onToggle}
    >
      <Icon size={16} aria-hidden="true" />
    </button>
  );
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
export function PaneSelector({ active, reviewing, onChange }: { active: Pane; reviewing: boolean; onChange: (pane: Pane) => void }) {
  return (
    <nav className="pane-selector" aria-label="Workspace panes">
      {panes.map((pane) => {
        const isReport = pane === 'map' && reviewing;
        const Icon = isReport ? FileText : paneIcons[pane];
        return (
          <button key={pane} type="button" aria-pressed={active === pane} onClick={() => onChange(pane)}>
            <Icon size={16} aria-hidden="true" />
            {isReport ? 'Report' : paneLabels[pane]}
          </button>
        );
      })}
    </nav>
  );
}

const addValue = '__add__';

export function WorkspaceHeader({
  repositories,
  loaded,
  repository,
  health,
  theme,
  onTheme,
  onSelect,
  adding,
  onAdd,
  leftOpen,
  rightOpen,
  onToggleLeft,
  onToggleRight,
}: {
  repositories: RepositorySummary[];
  loaded?: 'loading' | 'error' | 'ready';
  repository?: RepositorySummary;
  health?: 'loading' | 'error' | 'ready';
  theme: Theme;
  onTheme: () => void;
  onSelect: (id: string) => void;
  adding: boolean;
  onAdd: () => void;
  leftOpen: boolean;
  rightOpen: boolean;
  onToggleLeft: () => void;
  onToggleRight: () => void;
}) {
  return (
    <header>
      <PaneToggle side="left" open={leftOpen} controls="left-pane" onToggle={onToggleLeft} />
      <span className="brand">Repo Master</span>
      <span className="header-separator" aria-hidden="true">
        /
      </span>
      <label className="repository-picker">
        <span className="sr-only">Repository</span>
        <select
          value={adding ? addValue : (repository?.id ?? '')}
          disabled={loaded !== 'ready'}
          onChange={(event) => (event.target.value === addValue ? onAdd() : onSelect(event.target.value))}
        >
          {!repository && !adding && <option value="">{loaded === 'error' ? 'Unavailable' : loaded === 'ready' ? 'No repository' : 'Loading…'}</option>}
          {repositories.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.id} · {candidate.defaultBranch}
              {candidate.status === 'ready' ? '' : ` · ${(candidate.status === 'queued' && waitingForGithub(candidate.failureReason)) || (candidate.status === 'browsable' ? 'loading merges' : candidate.status)}`}
            </option>
          ))}
          <option value={addValue}>Add repository…</option>
        </select>
      </label>
      <span className="header-spacer" />
      <ApiStatus state={health} />
      <ThemeToggle theme={theme} onToggle={onTheme} />
      <PaneToggle side="right" open={rightOpen} controls="right-pane" onToggle={onToggleRight} />
    </header>
  );
}

/** Repository context above the exploration map. */
export function MapBar({ repository }: { repository?: RepositorySummary }) {
  return <div className="map-bar"><span className="map-bar-repo">{repository?.id ?? 'No repository'}</span></div>;
}
