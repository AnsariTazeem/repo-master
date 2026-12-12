import { dependentPackages, loadWorkspace } from '../packages/index.ts';
import type { WorkspaceLocator } from './build-graph.ts';
import type { ScopePackages } from './revision-files.ts';

export interface WorkspaceScope {
  packages: ScopePackages;
  locator: WorkspaceLocator;
}

/**
 * Package awareness for one revision of a monorepo: which package owns a file, which packages depend on it and
 * where package names and path aliases point. Undefined for a repository without workspace manifests.
 */
export async function workspaceScope(repositoryPath: string, commit: string): Promise<WorkspaceScope | undefined> {
  try {
    const workspace = await loadWorkspace(repositoryPath, commit);
    if (!workspace.packages.some((pkg) => pkg.kind !== 'folder')) return undefined;
    return {
      packages: {
        packageOf: (path) => workspace.resolver.packageOf(path)?.path,
        dependents: (seeds) => dependentPackages(workspace, seeds),
      },
      locator: workspace.resolver,
    };
  } catch {
    return undefined;
  }
}
