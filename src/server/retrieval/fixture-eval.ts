import type { RetrievedEvidence } from './retrieve.ts';

export interface LabeledSpan {
  id: string;
  merge: number;
  repository: string;
  path: string;
  startLine: number;
  endLine: number;
  /** Text that must appear on the labeled lines of the pinned source. */
  anchor: string;
}

export interface RetrievalQuestion {
  id: string;
  merge: number;
  question: string;
  required: string[];
}

export interface RetrievalFixture {
  version: number;
  merges: Array<{ repository: string; merge: number; landed: string }>;
  spans: LabeledSpan[];
  questions: RetrievalQuestion[];
}

/** An excerpt covers a labeled span when it is from the same file at the landed revision and holds at least half of the span's lines. */
export function covers(item: Pick<RetrievedEvidence, 'repository' | 'commit' | 'path' | 'startLine' | 'endLine'>, span: LabeledSpan, landed: string) {
  if (item.repository !== span.repository || item.commit !== landed || item.path !== span.path) return false;
  const overlap = Math.min(item.endLine, span.endLine) - Math.max(item.startLine, span.startLine) + 1;
  return overlap >= Math.ceil((span.endLine - span.startLine + 1) / 2);
}

export interface QuestionScore {
  id: string;
  question: string;
  required: number;
  found: string[];
  missed: string[];
  recallAt3: number;
  top: string[];
}

/** Fraction of the required spans covered by the first `k` results. */
export function scoreQuestion(
  question: RetrievalQuestion,
  evidence: Array<Pick<RetrievedEvidence, 'id' | 'repository' | 'commit' | 'path' | 'startLine' | 'endLine'>>,
  fixture: RetrievalFixture,
  k = 3,
): QuestionScore {
  const landed = fixture.merges.find((merge) => merge.merge === question.merge)?.landed ?? '';
  const top = evidence.slice(0, k);
  const spans = question.required.map((id) => {
    const span = fixture.spans.find((candidate) => candidate.id === id && candidate.merge === question.merge);
    if (!span) throw new Error(`Question ${question.id} requires unknown span ${id}`);
    return span;
  });
  const found = spans.filter((span) => top.some((item) => covers(item, span, landed))).map((span) => span.id);
  return {
    id: question.id,
    question: question.question,
    required: spans.length,
    found,
    missed: spans.filter((span) => !found.includes(span.id)).map((span) => span.id),
    recallAt3: spans.length ? found.length / spans.length : 1,
    top: top.map((item) => item.id),
  };
}

export function summarize(scores: QuestionScore[]) {
  const required = scores.reduce((sum, score) => sum + score.required, 0);
  const found = scores.reduce((sum, score) => sum + score.found.length, 0);
  return {
    questions: scores.length,
    macroRecallAt3: scores.length ? scores.reduce((sum, score) => sum + score.recallAt3, 0) / scores.length : 0,
    microRecallAt3: required ? found / required : 0,
  };
}
