import { maxCandidates, type Candidate } from './baseline.ts';
import { rank, type RankOptions } from './rank.ts';

export interface EvalCase {
  id: string;
  /** The fixed candidate pool shared by every ranker. */
  candidates: Candidate[];
  questions: Array<{ id: string; question: string; required: string[] }>;
}

export interface QuestionResult {
  id: string;
  found: number;
  required: number;
  top3: string[];
  latencyMs: number;
  ranker: string;
  status: string;
  reason?: string;
}

export interface EvalReport {
  ranker: 'baseline' | 'sie';
  recallAt3: number;
  found: number;
  required: number;
  medianLatencyMs: number;
  questions: QuestionResult[];
}

/** Runs the fixed questions over the fixed pools. Recall@3 is found required IDs over required IDs. */
export async function evaluateRanker(cases: EvalCase[], ranker: 'baseline' | 'sie', options: RankOptions = {}): Promise<EvalReport> {
  const questions: QuestionResult[] = [];
  for (const group of cases) {
    for (const item of group.questions) {
      const began = performance.now();
      const ranked = await rank(group.candidates.slice(0, maxCandidates), item.question, { ranker, describe: (candidate) => candidate.text, rerank: options });
      const latencyMs = Math.round((performance.now() - began) * 100) / 100;
      const top3 = ranked.items.slice(0, 3).map(({ id }) => id);
      questions.push({
        id: item.id,
        found: item.required.filter((id) => top3.includes(id)).length,
        required: item.required.length,
        top3,
        latencyMs,
        ranker: ranked.ranker.used,
        status: ranked.ranker.status,
        ...(ranked.ranker.reason ? { reason: ranked.ranker.reason } : {}),
      });
    }
  }
  const found = questions.reduce((sum, item) => sum + item.found, 0);
  const required = questions.reduce((sum, item) => sum + item.required, 0);
  const latencies = questions.map((item) => item.latencyMs).sort((a, b) => a - b);
  const middle = Math.floor(latencies.length / 2);
  const median = latencies.length % 2 ? latencies[middle] : ((latencies[middle - 1] ?? 0) + (latencies[middle] ?? 0)) / 2;
  return { ranker, recallAt3: required ? found / required : 0, found, required, medianLatencyMs: median, questions };
}
