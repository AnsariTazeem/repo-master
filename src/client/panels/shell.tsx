import { useEffect, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { ChevronDown, ChevronUp, FileText, MessageSquare, Moon, Network, PanelLeft, PanelRight, Sun, X } from 'lucide-react';
import type { MergeRecord, RepositorySummary } from '../api.ts';
import { waitingForGithub } from '../state-view.ts';
import { useWorkspace, workspaceStore } from '../store.ts';
import {
  clampDockHeight,
  dockHeightForKey,
  dockLimits,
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

export function DockClose({ onClose }: { onClose: () => void }) {
  return (
    <button type="button" className="dock-close icon-button" aria-label="Close report" onClick={onClose}>
      <X size={16} aria-hidden="true" />
    </button>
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

/** Strip above the map naming the repository and the selected PR. */
export function MapBar({
  repository,
  merge,
  reportClosed,
  onShowReport, onAsk, onReturn,
}: {
  repository?: RepositorySummary;
  merge?: MergeRecord;
  reportClosed: boolean;
  onShowReport: () => void;
  onAsk?: () => void;
  onReturn?: () => void;
}) {
  return (
    <div className="map-bar">
      {repository ? (
        <>
          {onReturn ? <button type="button" className="map-bar-repo map-bar-back" aria-label={`Return to ${repository.id} repository`} onClick={onReturn}>{repository.id}</button>
            : <span className="map-bar-repo">{repository.id}</span>}
          {merge && (
            <>
              <span className="map-bar-pr">#{merge.number}</span>
              {merge.title && <span className="map-bar-title">{merge.title}</span>}
              {reportClosed && (
                <button type="button" className="show-report" onClick={onShowReport}>
                  Show report
                </button>
              )}
            </>
          )}
          {onAsk && <button type="button" className="map-ask" onClick={onAsk} aria-label="Ask about this change" title="Ask about this change">
            <MessageSquare size={15} aria-hidden="true" /><span>Ask about this change</span>
          </button>}
        </>
      ) : (
        <span className="map-bar-repo">No repository</span>
      )}
    </div>
  );
}
