import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { ChevronDown, ChevronUp, CircleHelp, FileText, GitBranch, MessageSquare, Network, PanelLeftClose, PanelLeftOpen, X } from 'lucide-react';
import type { MergeRecord, RepositorySummary } from '../api.ts';
import { repositoryBranchDisplay } from '../repository-branch.ts';
import { ProductHeader } from './product-header.tsx';
import { waitingForGithub } from '../state-view.ts';
import { ChatDisclosure, toggleChatPane } from './chat-disclosure.tsx';
import { workspaceStore } from '../store.ts';
import {
  clampDockHeight,
  compactBreakpoint,
  dockHeightForKey,
  dockLimits,
  panes,
  type Pane,
} from '../workspace-layout.ts';

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

/** `[` toggles the left pane, `]` the right pane and Escape leaves the selected merge, except while typing or when a popover already used the key. */
export function usePaneShortcuts() {
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || isTyping(event.target)) return;
      // Let the browser dismiss a disclosure without also leaving the selected PR.
      if ('popover' in HTMLElement.prototype && document.querySelector('[popover]:popover-open')) return;
      const { toggleLeft, backToRepository } = workspaceStore().getState();
      if (event.key === '[' && window.innerWidth >= compactBreakpoint) {
        const trigger = document.getElementById('toggle-navigation-pane');
        if (!trigger) return;
        const movingFocus = document.activeElement?.closest('#left-pane');
        toggleLeft();
        if (movingFocus) trigger.focus({ preventScroll: true });
      }
      else if (event.key === ']') toggleChatPane(!!document.activeElement?.closest('#right-pane, #expand-chat-pane'));
      else if (event.key === 'Escape') backToRepository();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}

/** The same edge control remains available when the repository index is closed. */
export function NavigationToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const Icon = open ? PanelLeftClose : PanelLeftOpen;
  const label = open ? 'Collapse navigation pane' : 'Expand navigation pane';
  return <button id="toggle-navigation-pane" type="button" className="icon-button pane-toggle pane-toggle-left"
    aria-expanded={open} aria-controls="left-pane" aria-keyshortcuts="["
    aria-label={label} title={`${label} ([)`} onClick={onToggle}>
    <Icon size={16} aria-hidden="true" />
  </button>;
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

export function ApiStatus({ state }: { state?: 'loading' | 'error' | 'ready' }) {
  const text = state === 'ready' ? 'API connected' : state === 'error' ? 'API unavailable' : 'Connecting to the API…';
  return (
    <span className={`api-status api-${state ?? 'loading'}`} role="status">
      <span className="api-dot" aria-hidden="true" />
      <span className="sr-only">{text}</span>
      <span className="connection-caption" aria-hidden="true">{state === 'ready' ? 'Connected' : state === 'error' ? 'Disconnected' : 'Connecting…'}</span>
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
  const [maximum, setMaximum] = useState<number>();
  const [measured, setMeasured] = useState<number>();
  const handle = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const dock = handle.current?.parentElement;
    const measure = () => {
      if (dock?.classList.contains('is-open') && dock.offsetHeight) setMeasured(dock.offsetHeight);
      if (element.clientHeight) setMaximum(clampDockHeight(Number.MAX_SAFE_INTEGER, element.clientHeight));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (dock) observer.observe(dock);
    return () => observer.disconnect();
  }, [container]);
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
    const next = dockHeightForKey(event.key, measured ?? height, room());
    if (next === undefined) return;
    event.preventDefault();
    onChange(next);
  };
  const visibleHeight = maximum === undefined ? measured ?? height : Math.min(measured ?? height, maximum);
  return (
    <div
      ref={handle}
      className="dock-handle"
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize report"
      aria-valuemin={dockLimits.min}
      aria-valuemax={maximum}
      aria-valuenow={visibleHeight}
      aria-valuetext={`${visibleHeight} pixels`}
      aria-keyshortcuts="ArrowUp ArrowDown Home End"
      title="Drag or use the up and down arrow keys to resize the report"
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
    />
  );
}

export function DockClose({ onClose }: { onClose: () => void }) {
  return (
    <button type="button" className="dock-close icon-button" aria-label="Close report" title="Close report" onClick={onClose}>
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
      title={open ? 'Collapse report' : 'Expand report'}
      onClick={onToggle}
    >
      <Icon size={16} aria-hidden="true" />
    </button>
  );
}

const addValue = '__add__';

function repositoryStatusText(repo: RepositorySummary): string {
  const waiting = waitingForGithub(repo.failureReason);
  switch (repo.status) {
    case 'ready': return '';
    case 'queued': return waiting ?? 'Waiting to import';
    case 'importing': return 'Importing';
    case 'browsable': return waiting ?? 'Loading PRs';
    case 'partial': return 'Limited PR history';
    case 'failed': return 'Import failed';
  }
}

export function WorkspaceHeader({ repositories, loaded, repository, onSelect, adding, onAdd }: {
  repositories: RepositorySummary[];
  loaded?: 'loading' | 'error' | 'ready';
  repository?: RepositorySummary;
  onSelect: (id: string) => void;
  adding: boolean;
  onAdd: () => void;
}) {
  return <ProductHeader variant="workspace">
    <label className="repository-picker" data-selected={repository && !adding ? true : undefined}>
      <span className="sr-only">Repository</span>
      <select
        value={adding ? addValue : (repository?.id ?? '')}
        disabled={loaded !== 'ready'}
        onChange={(event) => (event.target.value === addValue ? onAdd() : onSelect(event.target.value))}
      >
        {!repository && !adding && <option value="">{loaded === 'error' ? 'Unavailable' : loaded === 'ready' ? 'No repository' : 'Loading…'}</option>}
        {repositories.map((candidate) => (
          <option key={candidate.id} value={candidate.id}>
            {candidate.id}{candidate.id !== repository?.id && repositoryStatusText(candidate) ? ` (${repositoryStatusText(candidate)})` : ''}
          </option>
        ))}
        <option value={addValue}>Add repository…</option>
      </select>
      {repository && !adding && <span className="repository-short-name" aria-hidden="true">{repository.name}</span>}
      <ChevronDown size={13} aria-hidden="true" />
    </label>
  </ProductHeader>;
}

/** Import coverage belongs with the repository index, not the product masthead. */
export function RepositoryContext({ repository, health }: {
  repository?: RepositorySummary;
  health?: 'loading' | 'error' | 'ready';
}) {
  const branch = repository ? repositoryBranchDisplay(repository) : undefined;
  return <div className="repository-context-footer" aria-label="Repository status" role="group">
    <div className="repository-context-line">
      {branch && <span className="workspace-branch" title={branch.description}>
        <GitBranch size={13} aria-hidden="true" /><span className="sr-only">{branch.description}</span><span aria-hidden="true">{branch.label}</span>
      </span>}
      <ApiStatus state={health} />
    </div>
    {repository?.status === 'partial' && <>
      <button className="history-coverage" type="button" popoverTarget="history-coverage-note" aria-label="Limited PR history: show why">
        <CircleHelp size={15} aria-hidden="true" /><span>Limited PR history</span>
      </button>
      <div className="history-coverage-note" id="history-coverage-note" popover="auto">
        <strong>Limited PR history</strong>
        <p>{repository.failureReason || 'Some merged PR data is unavailable. You can still explore the imported data.'}</p>
        <button type="button" popoverTarget="history-coverage-note" popoverTargetAction="hide">Close</button>
      </div>
    </>}
  </div>;
}

/** Strip above the map naming the repository and the selected PR. */
export function MapBar({
  repository,
  merge,
  reportClosed,
  onShowReport, onAsk, onReturn, reopenChat,
}: {
  repository?: RepositorySummary;
  merge?: MergeRecord;
  reportClosed: boolean;
  onShowReport: () => void;
  onAsk?: () => void;
  onReturn?: () => void;
  reopenChat?: boolean;
}) {
  return (
    <div className="map-bar">
      {repository ? (
        <>
          {onReturn ? <button type="button" className="map-bar-repo map-bar-back" aria-label={`Return to ${repository.id} repository`} onClick={onReturn}>{repository.id}</button>
            : <span className="map-bar-repo">{repository.id}</span>}
          {merge && (
            <>
              <button key={merge.number} type="button" className="map-bar-pr" aria-label={`Details for PR #${merge.number}`}
                popoverTarget="map-selected-pr" title="Pull request details">#{merge.number}<ChevronDown size={12} aria-hidden="true" /></button>
              <div key={`details-${merge.number}`} id="map-selected-pr" className="map-pr-details" popover="auto" role="status" aria-label="Pull request summary">
                <strong>#{merge.number} {merge.title}</strong>
                <p>{[merge.author, merge.mergedAt && new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(merge.mergedAt))].filter(Boolean).join(' · ')}</p>
                {onReturn && <button type="button" onClick={onReturn}>Back to repository</button>}
              </div>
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
      {reopenChat && <ChatDisclosure open={false} />}
    </div>
  );
}
