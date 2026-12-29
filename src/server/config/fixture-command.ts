// Developer fixture settings are selected without reading model or service credentials.
export function fixtureCommandEnvironment(): NodeJS.ProcessEnv {
  const { REPO_MASTER_GIT_ROOT, REPO_MASTER_DATA, REPO_MASTER_FETCH_BASE, REPO_MASTER_FIXTURE_FETCH_BASE } = process.env;
  return { REPO_MASTER_GIT_ROOT, REPO_MASTER_DATA, REPO_MASTER_FETCH_BASE, REPO_MASTER_FIXTURE_FETCH_BASE };
}
