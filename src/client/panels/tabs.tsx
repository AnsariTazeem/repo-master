import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { nextTabIndex } from '../workspace-panels.ts';

export interface TabDefinition {
  id: string;
  label: string;
  content: ReactNode;
}

/** Tablist with roving focus: arrow keys, Home and End move between tabs and select them. */
export function Tabs({
  label,
  tabs,
  active,
  onChange,
  idPrefix,
}: {
  label: string;
  tabs: TabDefinition[];
  active: string;
  onChange: (id: string) => void;
  idPrefix: string;
}) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const current = Math.max(0, tabs.findIndex((tab) => tab.id === active));
  const onKeyDown = (event: KeyboardEvent) => {
    const next = nextTabIndex(event.key, current, tabs.length);
    if (next === undefined) return;
    event.preventDefault();
    onChange(tabs[next].id);
    buttons.current[next]?.focus();
  };

  return (
    <>
      <div role="tablist" aria-label={label} onKeyDown={onKeyDown}>
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            ref={(element) => {
              buttons.current[index] = element;
            }}
            type="button"
            role="tab"
            id={`${idPrefix}-${tab.id}-tab`}
            aria-selected={index === current}
            aria-controls={`${idPrefix}-${tab.id}-panel`}
            tabIndex={index === current ? 0 : -1}
            onClick={() => onChange(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`${idPrefix}-${tabs[current].id}-panel`}
        aria-labelledby={`${idPrefix}-${tabs[current].id}-tab`}
        className="tab-panel"
      >
        {tabs[current].content}
      </div>
    </>
  );
}
