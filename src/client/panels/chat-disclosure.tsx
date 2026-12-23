import { MessageSquare, PanelRightClose } from 'lucide-react';
import { workspaceStore } from '../store.ts';
import { compactBreakpoint } from '../workspace-layout.ts';

const controlId = (open: boolean) => open ? 'collapse-chat-pane' : 'expand-chat-pane';

/** The two desktop controls trade places; keep keyboard focus on the surviving control. */
export function toggleChatPane(focusControl: boolean) {
  if (window.innerWidth < compactBreakpoint) return;
  const { rightOpen, toggleRight } = workspaceStore().getState();
  toggleRight();
  if (focusControl) {
    requestAnimationFrame(() => document.getElementById(controlId(!rightOpen))?.focus({ preventScroll: true }));
  }
}

export function ChatDisclosure({ open }: { open: boolean }) {
  const Icon = open ? PanelRightClose : MessageSquare;
  const label = open ? 'Collapse chat pane' : 'Expand chat pane';
  return (
    <button
      id={controlId(open)} type="button" className="chat-disclosure"
      aria-controls="right-pane" aria-expanded={open} aria-keyshortcuts="]"
      aria-label={label} title={`${label} (])`} onClick={() => toggleChatPane(true)}
    >
      <Icon size={16} aria-hidden="true" />
      {!open && <span>Chat</span>}
    </button>
  );
}
