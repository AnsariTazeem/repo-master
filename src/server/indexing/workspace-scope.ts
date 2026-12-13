import { loadWorkspace } from '../packages/index.ts';
import type { WorkspaceLocator } from './build-graph.ts';

export interface WorkspaceScope {
  locator: WorkspaceLocator;
}

/**
 * Package awareness for one revision of a monorepo: where package names and path aliases point.
 * Undefined for a repository without workspace manifests.
 */
export async function workspaceScope(repositoryPath: string, commit: string): Promise<WorkspaceScope | undefined> {
  try {
    const workspace = await loadWorkspace(repositoryPath, commit);
    if (!workspace.packages.some((pkg) => pkg.kind !== 'folder')) return undefined;
    return { locator: workspace.resolver };
  } catch {
    return undefined;
  }
}
