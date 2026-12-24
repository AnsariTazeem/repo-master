import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { File, ChevronUp } from 'lucide-react';

const query = '(max-width: 550px)';
function subscribe(onChange: () => void) {
  const screen = window.matchMedia(query);
  screen.addEventListener('change', onChange);
  return () => screen.removeEventListener('change', onChange);
}
const compact = () => window.matchMedia(query).matches;

/** On small screens the proof actions need more room than half a short canvas.
 * Use the native modal layer only after an explicit map interaction; arriving at
 * a linked Diff must not immediately obscure the report. */
export function MapFileInspector({ open, path, onOpen, onDismiss, children }: {
  open: boolean; path: string; onOpen: () => void; onDismiss: () => void; children: ReactNode;
}) {
  const narrow = useSyncExternalStore(subscribe, compact, () => false);
  const ref = useRef<HTMLDialogElement>(null);
  const modal = narrow && open;
  useEffect(() => {
    const dialog = ref.current;
    if (!modal || !dialog) return;
    dialog.showModal();
    return () => { if (dialog.open) dialog.close(); };
  }, [modal]);
  if (!narrow && open) return <>{children}</>;
  if (!open) return <button className="map-inspect-file" type="button" onClick={onOpen} aria-label={'Inspect selected file ' + path}>
    <File size={13} aria-hidden="true"/><span>{path.slice(path.lastIndexOf('/')+1)}</span><ChevronUp size={13} aria-hidden="true"/>
  </button>;
  return <dialog className="map-file-sheet" ref={ref} aria-label="Map file details"
    onKeyDown={event => {
      // The sheet owns Escape. Don't also trigger the workspace shortcut to leave the PR.
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onDismiss(); }
    }}
    onCancel={event=>{event.preventDefault();onDismiss();}}
    onClick={event=>{if(event.target !== event.currentTarget) return; const b=event.currentTarget.getBoundingClientRect();
      if(event.clientX < b.left || event.clientX > b.right || event.clientY < b.top || event.clientY > b.bottom) onDismiss();}}>
    {children}
  </dialog>;
}
