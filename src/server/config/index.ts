// Public entry of the config module.
export {
  ConfigError,
  defaultCollectionLimit,
  defaultDatabasePath,
  defaultFetchLimits,
  defaultGitRoot,
  defaultSieModel,
  defaultSieUrl,
  defaultWorkerCount,
  inheritedEnvironment,
  loadConfig,
  maxWorkerCount,
  parseAllowedOwners,
  parseLimit,
  parseTrustProxy,
  workerCount,
} from './load.ts';
export type { Config } from './load.ts';
