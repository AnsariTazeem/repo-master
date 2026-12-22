import { parseWorkspaceAddress, selectionAddress } from './selection-url.ts';
import type { workspaceStore } from './store.ts';

interface Navigation {
  location: Pick<Location, 'pathname' | 'search' | 'hash'>;
  history: Pick<History, 'state' | 'replaceState' | 'pushState'>;
  addEventListener(type: 'popstate', listener: () => void): void;
  removeEventListener(type: 'popstate', listener: () => void): void;
}

/** Replace old or noncanonical spellings in place. Only a changed user selection pushes a history entry. */
export function syncAddress(store: ReturnType<typeof workspaceStore>, browser: Navigation = window): () => void {
  const address = () => browser.location.pathname + browser.location.search;
  function readCurrent() {
    const raw = address();
    const parsed = parseWorkspaceAddress(raw);
    if (parsed.kind === 'invalid') return {};
    const { selection } = parsed;
    const canonical = selectionAddress(selection);
    if (canonical !== raw) {
      browser.history.replaceState(browser.history.state, '', canonical + browser.location.hash);
    }
    return selection;
  }

  readCurrent(); // Bootstrap seeded the store from this same address.
  let applying = false;
  const onPopState = () => {
    applying = true;
    try { store.getState().applySelection(readCurrent()); }
    finally { applying = false; }
  };
  browser.addEventListener('popstate', onPopState);
  const unsubscribe = store.subscribe((state, previous) => {
    if (applying || (state.repository === previous.repository && state.merge === previous.merge
      && state.report === previous.report && state.path === previous.path)) return;
    const next = selectionAddress(state);
    if (next === selectionAddress(previous) || next === address()) return;
    // The repository collection may return GitHub's preferred casing for the same link target.
    if (state.repository?.toLowerCase() === previous.repository?.toLowerCase()
      && state.merge === previous.merge && state.report === previous.report && state.path === previous.path) {
      browser.history.replaceState(browser.history.state, '', next + browser.location.hash);
    } else {
      browser.history.pushState(null, '', next);
    }
  });
  return () => {
    browser.removeEventListener('popstate', onPopState);
    unsubscribe();
  };
}
