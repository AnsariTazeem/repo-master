// Public entry of the analysis module.
export { buildImpactReport } from './impact/report.ts';
export type { ImpactResult } from './impact/report.ts';
export { impactDefaults } from './impact/traverse.ts';
export { buildOverviewReport } from './overview/report.ts';
export { sourceLanguage } from './overview/groups.ts';
export type { OverviewResult } from './overview/report.ts';
