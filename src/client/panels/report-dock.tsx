import type { CSSProperties, ReactNode, RefObject } from 'react';
import type { MergeRecord } from '../api.ts';
import { shortRevision7 } from '../dock-view.ts';
import { DockClose, DockResizer, DockToggle } from './shell.tsx';
import { Tabs, type TabDefinition } from './tabs.tsx';

/** The report under the map: PR header, Overview, Impact and Diff tabs, a drag handle and a collapsed one-row form. */
export function ReportDock({
  merge,
  number,
  open,
  height,
  container,
  tab,
  tabs,
  onTab,
  onToggle,
  onClose,
  onResize,
}: {
  merge?: MergeRecord;
  number: number;
  open: boolean;
  height: number;
  container: RefObject<HTMLElement | null>;
  tab: string;
  tabs: TabDefinition[];
  onTab: (id: string) => void;
  onToggle: () => void;
  onClose: () => void;
  onResize: (height: number) => void;
}) {
  const header: ReactNode = (
    <div className="dock-header">
      <code className="chip chip-mono">#{number}</code>
      {merge ? <h2 className="dock-title">{merge.title ?? `Merged PR #${number}`}</h2> : <span className="dock-title-skeleton skeleton-bar" aria-hidden="true" />}
      {merge?.label && <span className="chip">{merge.label}</span>}
      {merge && open && (
        <code className="dock-revisions" aria-label="Before and landed revisions">
          {shortRevision7(merge.before)} → {shortRevision7(merge.landed)}
        </code>
      )}
      <DockToggle open={open} controls={`report-${tab}-panel`} onToggle={onToggle} />
      <DockClose onClose={onClose} />
    </div>
  );
  return (
    <section className={`panel report dock glass${open ? ' is-open' : ''}`} aria-label="Report dock" style={{ '--dock-height': `${height}px` } as CSSProperties}>
      {open && <DockResizer height={height} container={container} onChange={onResize} />}
      {header}
      {open && (
        <div className="dock-tabs">
          <Tabs label="Report" idPrefix="report" active={tab} onChange={onTab} tabs={tabs} />
        </div>
      )}
    </section>
  );
}
