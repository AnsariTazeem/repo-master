/** Internal derived data namespace. The public owner/name is never replaced in a route or response. */
export function repositoryDataKey(repository: { owner: string; name: string; artifactKey?: string }): string {
  if (repository.artifactKey) {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(repository.artifactKey))
      throw new Error('Invalid repository artifact identity.');
    return 'artifact:' + repository.artifactKey;
  }
  // Compatibility for fixtures and unconfigured libraries; protected runtime never grants a legacy row.
  return repository.owner + '/' + repository.name;
}
