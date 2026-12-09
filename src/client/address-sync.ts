import { readSelection, sameSelection, selectionSearch } from './selection-url.ts';
import type { workspaceStore } from './store.ts';

/**
 * Keeps the page address and the store's selection in step: a changed selection pushes a history entry, and
 * back/forward navigation applies the address to the store. Returns a function that stops syncing.
 */
export function syncAddress(store: ReturnType<typeof workspaceStore>): () => void {
  const onPopState = () => store.getState().applySelection(readSelection(window.location.search));
  window.addEventListener('popstate', onPopState);
  const unsubscribe = store.subscribe((state) => {
    const current = readSelection(window.location.search);
    if (sameSelection(current, state)) return;
    const query = selectionSearch(state);
    window.history.pushState(null, '', query || window.location.pathname);
  });
  return () => {
    window.removeEventListener('popstate', onPopState);
    unsubscribe();
  };
}
