// The shape of a generated merged-PR overview, the JSON schema sent with the request, and the checks applied to a reply.

export type RiskLevel = 'low' | 'medium' | 'high';

export interface SummaryFact {
  title: string;
  line: string;
  /** Landed files that support the fact; never empty. */
  paths: string[];
}

export interface PullRequestSummary {
  summary: string;
  facts: SummaryFact[];
  risk: { level: RiskLevel; reasons: string[] };
  /** Downstream calls worth checking. */
  downstream: string[];
}

export const summaryLimits = { summary: 1200, title: 120, line: 300, reason: 300, downstream: 200, facts: 4, reasons: 4, calls: 5, pathsPerFact: 6 };

const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength });

/** JSON schema sent as `response_format`. */
export const summarySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'facts', 'risk', 'downstream'],
  properties: {
    summary: text(summaryLimits.summary),
    facts: {
      type: 'array',
      minItems: 2,
      maxItems: summaryLimits.facts,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'line', 'paths'],
        properties: {
          title: text(summaryLimits.title),
          line: text(summaryLimits.line),
          paths: { type: 'array', minItems: 1, maxItems: summaryLimits.pathsPerFact, items: { type: 'string', minLength: 1, maxLength: 500 } },
        },
      },
    },
    risk: {
      type: 'object',
      additionalProperties: false,
      required: ['level', 'reasons'],
      properties: {
        level: { type: 'string', enum: ['low', 'medium', 'high'] },
        reasons: { type: 'array', minItems: 1, maxItems: summaryLimits.reasons, items: text(summaryLimits.reason) },
      },
    },
    downstream: { type: 'array', maxItems: summaryLimits.calls, items: text(summaryLimits.downstream) },
  },
} as const;

export type ParsedSummary = { ok: true; summary: PullRequestSummary; droppedFacts: number } | { ok: false; reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const clean = (value: unknown, maxLength: number) => (typeof value === 'string' && value.trim() && value.length <= maxLength ? value.trim() : undefined);

function strings(value: unknown, maxLength: number, maxItems: number): string[] | undefined {
  if (!Array.isArray(value) || value.length > maxItems) return undefined;
  const items = value.map((item) => clean(item, maxLength));
  return items.every((item) => item !== undefined) ? (items as string[]) : undefined;
}

/**
 * Validates a reply against the schema and keeps only facts that cite landed files. A fact citing files
 * outside `landedPaths` loses those paths, and is dropped when none remain.
 */
export function parseSummary(raw: unknown, landedPaths: ReadonlySet<string>): ParsedSummary {
  if (!isRecord(raw)) return { ok: false, reason: 'The reply is not an object.' };
  const summary = clean(raw.summary, summaryLimits.summary);
  if (!summary) return { ok: false, reason: 'The summary paragraph is missing.' };
  if (!Array.isArray(raw.facts) || raw.facts.length > summaryLimits.facts) return { ok: false, reason: 'The facts are missing or too many.' };
  const facts: SummaryFact[] = [];
  let droppedFacts = 0;
  for (const entry of raw.facts) {
    if (!isRecord(entry)) return { ok: false, reason: 'A fact is malformed.' };
    const title = clean(entry.title, summaryLimits.title);
    const line = clean(entry.line, summaryLimits.line);
    const paths = strings(entry.paths, 500, summaryLimits.pathsPerFact);
    if (!title || !line || !paths) return { ok: false, reason: 'A fact is malformed.' };
    const cited = [...new Set(paths.filter((path) => landedPaths.has(path)))];
    if (cited.length) facts.push({ title, line, paths: cited });
    else droppedFacts += 1;
  }
  if (!facts.length) return { ok: false, reason: 'No fact cites a landed file.' };
  const risk = raw.risk;
  if (!isRecord(risk) || (risk.level !== 'low' && risk.level !== 'medium' && risk.level !== 'high')) return { ok: false, reason: 'The risk level is missing.' };
  const reasons = strings(risk.reasons, summaryLimits.reason, summaryLimits.reasons);
  if (!reasons?.length) return { ok: false, reason: 'The risk reasons are missing.' };
  const downstream = strings(raw.downstream, summaryLimits.downstream, summaryLimits.calls);
  if (!downstream) return { ok: false, reason: 'The downstream calls are malformed.' };
  return { ok: true, summary: { summary, facts, risk: { level: risk.level, reasons }, downstream }, droppedFacts };
}
