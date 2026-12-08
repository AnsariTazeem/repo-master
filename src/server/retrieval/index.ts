// Public entry of the retrieval module.
export { baselineOrder, maxCandidates } from './baseline.ts';
export { buildRevisionPool, poolLimits } from './evidence.ts';
export { isRankerChoice, rank } from './rank.ts';
export type { RankOptions, RankerChoice, RankerReport } from './rank.ts';
export { isMergeNumber, isQuestion, isRevision, parseRepositoryName, questionError, rankerError } from './request.ts';
export { retrievalLimits, retrieveEvidence, retrieveRevisionEvidence } from './retrieve.ts';
