import type { RankerReport } from './rank.ts';

/** One labeled question scored with one ranker over the shared candidate pool. */
export interface LabeledQuestionResult {
  id: string;
  question: string;
  found: number;
  required: number;
  recallAt3: number;
  /** Time of the whole retrieval call, in milliseconds. */
  latencyMs: number;
  ranker: RankerReport;
  /** IDs of the candidates the ranker ordered, sorted so pools compare directly. */
  pool: string[];
  /** True when semantic matches took part in this question's ordering. */
  hybrid?: boolean;
  /** Why the question was ordered lexically although semantic search was asked for. */
  searchReason?: string;
  top3: string[];
  missed: string[];
}

export interface LabeledReport {
  ranker: 'baseline' | 'sie' | 'hybrid';
  macroRecallAt3: number;
  microRecallAt3: number;
  found: number;
  required: number;
  questions: LabeledQuestionResult[];
}

export interface ComparisonRow {
  id: string;
  question: string;
  required: number;
  baselineFound: number;
  sieFound: number;
  baselineRecallAt3: number;
  sieRecallAt3: number;
  baselineLatencyMs: number;
  sieLatencyMs: number;
  /** `ok` when the reranker ordered the pool; `unavailable` rows were scored with the baseline order. */
  sieStatus: RankerReport['status'];
  samePool: boolean;
}

export interface Comparison {
  baseline: Pick<LabeledReport, 'found' | 'required' | 'macroRecallAt3' | 'microRecallAt3'>;
  sie: Pick<LabeledReport, 'found' | 'required' | 'macroRecallAt3' | 'microRecallAt3'>;
  rows: ComparisonRow[];
}

const totals = ({ found, required, macroRecallAt3, microRecallAt3 }: LabeledReport) => ({ found, required, macroRecallAt3, microRecallAt3 });

/** Joins two labeled reports by question, one row per question of the baseline report. */
export function compareLabeled(baseline: LabeledReport, sie: LabeledReport): Comparison {
  const sieById = new Map(sie.questions.map((question) => [question.id, question]));
  const rows = baseline.questions.map((base): ComparisonRow => {
    const other = sieById.get(base.id);
    if (!other) throw new Error(`The sie report has no result for ${base.id}`);
    return {
      id: base.id,
      question: base.question,
      required: base.required,
      baselineFound: base.found,
      sieFound: other.found,
      baselineRecallAt3: base.recallAt3,
      sieRecallAt3: other.recallAt3,
      baselineLatencyMs: base.latencyMs,
      sieLatencyMs: other.latencyMs,
      sieStatus: other.ranker.status,
      samePool: base.pool.length === other.pool.length && base.pool.every((id, index) => id === other.pool[index]),
    };
  });
  return { baseline: totals(baseline), sie: totals(sie), rows };
}

/** A short text table: question, baseline found, sie found, latency. */
export function formatComparison(comparison: Comparison): string {
  const head = ['question', 'baseline', 'sie', 'latency ms (baseline / sie)'];
  const lines = comparison.rows.map((row) => [
    row.id,
    `${row.baselineFound}/${row.required}`,
    `${row.sieFound}/${row.required}${row.sieStatus === 'ok' ? '' : ' (fallback)'}`,
    `${row.baselineLatencyMs} / ${row.sieLatencyMs}`,
  ]);
  lines.push(['total', `${comparison.baseline.found}/${comparison.baseline.required}`, `${comparison.sie.found}/${comparison.sie.required}`, '']);
  const widths = head.map((title, column) => Math.max(title.length, ...lines.map((line) => line[column].length)));
  return [head, ...lines].map((line) => line.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd()).join('\n');
}

type Recall = Pick<LabeledReport, 'found' | 'required'>;

/** Recall@3 of the labeled questions for each way of searching; a missing entry was not measured. */
export interface RecallSummary {
  lexical?: Recall;
  rerank?: Recall;
  hybrid?: Recall;
}

const share = (recall: Recall) => `${recall.found}/${recall.required} = ${recall.required ? (recall.found / recall.required).toFixed(3) : '0.000'}`;

/** Three lines, one per way of searching, with the reason for any that was not measured. */
export function formatRecallSummary(summary: RecallSummary): string {
  const rows: Array<[string, Recall | undefined]> = [
    ['lexical', summary.lexical],
    ['rerank only', summary.rerank],
    ['hybrid + rerank', summary.hybrid],
  ];
  return [
    'recall@3 over the labeled questions',
    ...rows.map(([name, recall]) => `${name.padEnd(16)}${recall ? share(recall) : 'not measured (needs SIE_API_KEY)'}`),
  ].join('\n');
}

/** True when hybrid search finds fewer required spans than reranking alone. */
export const hybridFallsBehind = ({ rerank, hybrid }: RecallSummary) => !!rerank && !!hybrid && hybrid.found < rerank.found;
