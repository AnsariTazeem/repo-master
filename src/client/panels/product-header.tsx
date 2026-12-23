import { useEffect, type ReactNode } from 'react';
import { GitBranch, Moon, Sun } from 'lucide-react';
import githubMark from '../assets/entry/github-mark.svg';
import { useWorkspace, workspaceStore } from '../store.ts';
import { toggleTheme } from '../workspace-layout.ts';
import '../product-header.css';

const productRepository = 'https://github.com/AnsariTazeem/repo-master';

/** The optional center slot is for the active repository, not pane controls. */
export function ProductHeader({ children, variant = 'start' }: { children?: ReactNode; variant?: 'start' | 'workspace' }) {
  const theme = useWorkspace(state => state.theme);
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  const ThemeIcon = theme === 'dark' ? Sun : Moon;
  return <header className={`product-header ${variant}-header`}>
    <span className="entry-brand"><span className="entry-brand-mark" aria-hidden="true"><GitBranch size={17} /></span>Repo Master</span>
    {children && <div className="product-context">{children}</div>}
    <div className="product-actions">
      <button type="button" className="product-theme" title={`Switch to ${toggleTheme(theme)} theme`} onClick={() => workspaceStore().getState().toggleTheme()} aria-label={`Switch to ${toggleTheme(theme)} theme`}>
        <ThemeIcon size={16} aria-hidden="true" />
      </button>
      <a className="entry-star" href={productRepository} aria-label="Star Repo Master on GitHub" target="_blank" rel="noopener noreferrer">
        <img src={githubMark} alt="" width="15" height="15" />
        <span><span className="entry-star-verb">Star on </span>GitHub</span>
      </a>
    </div>
  </header>;
}
