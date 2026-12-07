import { findRepository, repositoryId } from '../merges/catalog.ts';
import type { Store } from '../store/store.ts';
import { GithubError, type GithubClient } from './github.ts';
import type { Importer } from './importer.ts';
import { parseBranch, parseRepositoryUrl, RequestError } from './repository-url.ts';

export interface ImportService {
  /** Validates the request, resolves the repository on GitHub, queues the import and returns promptly. */
  submit(input: { url?: unknown; branch?: unknown }): Promise<{ id: string; owner: string; name: string; defaultBranch: string; branch: string; status: string }>;
}

export function createImportService({
  store,
  github,
  importer,
  now = Date.now,
}: {
  store: Store;
  github: GithubClient;
  importer: Importer;
  now?: () => number;
}): ImportService {
  const unavailable = (error: unknown) => {
    if (error instanceof GithubError) {
      throw new RequestError(error.message, error.status === 404 ? 404 : error.retryable ? 503 : 502);
    }
    throw error;
  };

  return {
    async submit({ url, branch: requested }) {
      const ref = parseRepositoryUrl(url);
      const branch = parseBranch(requested);
      const identity = await github.repository(ref.owner, ref.name).catch(unavailable);
      if (branch && !(await github.branchExists(identity.owner, identity.name, branch).catch(unavailable))) {
        throw new RequestError(`The branch ${branch} was not found.`, 404);
      }
      store.enqueueImport({ ...identity, branch }, now());
      const repository = findRepository(store, identity.owner, identity.name)!;
      const summary = {
        id: repositoryId(repository),
        owner: repository.owner,
        name: repository.name,
        defaultBranch: repository.defaultBranch,
        branch: repository.branch ?? repository.defaultBranch,
        status: repository.status === 'active' ? 'ready' : (repository.status ?? 'queued'),
      };
      importer.kick();
      return summary;
    },
  };
}
