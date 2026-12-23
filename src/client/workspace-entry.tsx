import type { ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { ProductHeader } from './panels/product-header.tsx';
import { syncAddress } from './address-sync.ts';
import { isInvalidWorkspaceAddress, readSelection } from './selection-url.ts';
import { workspaceStore, type Selection } from './store.ts';

export function WorkspaceLoading({ repository }: { repository: string }) {
  return <div className="start-shell"><ProductHeader /><main className="start-page" role="status" aria-busy="true">Opening {repository}…</main></div>;
}

function InvalidWorkspaceLink() {
  return <div className="start-shell"><ProductHeader /><main className="start-page">
    <section className="start-hero"><h1>Workspace link not found</h1>
      <p className="start-lead">Check the link, or open a repository from the start page.</p>
      <a href="/">Open a repository</a>
    </section>
  </main></div>;
}

const address = () => window.location.pathname + window.location.search;

function pageTitle(selection: Selection) {
  if (!selection.repository) return 'Repo Master';
  if (!selection.merge) return `${selection.repository} · Repo Master`;
  const tab = selection.report ?? 'overview';
  return `${tab[0].toUpperCase()}${tab.slice(1)} · PR #${selection.merge} · ${selection.repository} · Repo Master`;
}

export function mountWorkspace(Workspace: ComponentType) {
  const element = document.getElementById('root');
  if (!element) throw new Error('Workspace root is missing');
  const root = createRoot(element);
  const store = workspaceStore(readSelection(address()));
  syncAddress(store);
  const updateTitle = () => {
    const title = isInvalidWorkspaceAddress(address()) ? 'Workspace link not found · Repo Master' : pageTitle(store.getState());
    if (document.title !== title) document.title = title;
  };
  const render = () => {
    updateTitle();
    root.render(isInvalidWorkspaceAddress(address()) ? <InvalidWorkspaceLink /> : <Workspace />);
  };
  store.subscribe(updateTitle);
  window.addEventListener('popstate', render);
  render();
}
