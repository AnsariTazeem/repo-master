import { readSourceRange } from '../git/index.ts';
import { type GraphStore, fileKind, fileKindNames, indexRevision } from '../indexing/index.ts';
import { type ImpactResult, sourceLanguage } from '../analysis/index.ts';
import type { SemanticSearch } from '../embeddings/index.ts';
import { type RankOptions, type RankerChoice, type RankerReport, baselineOrder, maxCandidates, rank, reciprocalRankFusion, semanticFor, terms } from '../retrieval/index.ts';
import { redactByRules } from './screen.ts';
import { collectEvidence, type ChatEvidence } from './evidence.ts';
import { chatSearchWords, isChatSourcePath, isRepositoryOverview, repositoryFileEvidence } from './files.ts';

const maxGroups = 6;
/** Changed symbols are required anchors: they keep their place among the ranked candidates. */
const maxAnchors = 3;
const maxPerGroup = 2;

export interface Citation {
  /** Position in the answer; sentences refer to it as `[id]`. */
  id: number;
  path: string;
  startLine: number;
  endLine: number;
  revision: string;
  shortRevision: string;
  symbol: string;
  kind: ChatEvidence['kind'];
  /** Present when the cited code lies on an impact path of the selected merge. */
  impact?: { endpoint: string; dependent?: string };
}

export interface AnswerSentence {
  text: string;
  citations: number[];
}

export interface ChatScope {
  repository: string;
  revision: string;
  merge?: number;
  path?: string;
}

export interface ActionStep {
  step: 'impact' | 'retrieve' | 'rank' | 'cite' | 'screen' | 'route' | 'tool' | 'answer';
  outcome: string;
}

export interface ChatAnswer {
  scope: ChatScope;
  question: string;
  sentences: AnswerSentence[];
  /** What could not be verified. These statements make no claim about the code. */
  unverified: string[];
  citations: Citation[];
  ranker: RankerReport;
  actions: ActionStep[];
  candidates: { retrieved: number; ranked: number };
}

export const shortRevision = (revision: string) => revision.slice(0, 7);

const lineLabel = (item: Pick<ChatEvidence, 'startLine' | 'endLine'>) =>
  item.startLine === item.endLine ? `line ${item.startLine}` : `lines ${item.startLine}-${item.endLine}`;

function describe(item: ChatEvidence): string {
  const where = `in ${item.path} (${lineLabel(item)})`;
  switch (item.role) {
    case 'changed':
      return `${item.name} ${where} changed in this merge`;
    case 'dependent': {
      const hops = item.impact?.hops ?? 1;
      return `${item.name} ${where} depends on ${item.impact?.endpointName}, which changed in this merge (${hops} ${hops === 1 ? 'hop' : 'hops'})`;
    }
    case 'changed-file': {
      const kind = fileKind(item.path);
      return kind === 'code-indexed'
        ? `${item.path} (${lineLabel(item)}) changed in this merge, and symbol-level analysis is unavailable for it`
        : `${item.path} (${lineLabel(item)}) is a ${fileKindNames[kind]} that changed in this merge; it has no symbols, so it is analyzed at file level`;
    }
    case 'discovered':
      return `${item.path} (${lineLabel(item)}) contains relevant source or documentation`;
    default:
      return `${item.name} ${where} matches the question`;
  }
}

function coverageNotes(impact: ImpactResult | undefined, scope: ChatScope): string[] {
  const notes: string[] = [];
  if (!scope.merge) return notes;
  if (!impact || impact.state === 'unavailable') {
    notes.push(`Impact analysis was unavailable${impact?.state === 'unavailable' ? ` (${impact.reason})` : ''}, so dependents of this merge are unverified.`);
    return notes;
  }
  const listed = impact.effects.find((section) => section.group === 'file-level')?.files ?? [];
  if (listed.length) {
    const languages = [...new Set(listed.map((file) => sourceLanguage(file.path)))].sort();
    notes.push(`${languages.join(', ')} ${listed.length === 1 ? 'file is' : 'files are'} listed at file level; no claim is made about what calls ${listed.length === 1 ? 'it' : 'them'}.`);
  }
  for (const limit of impact.coverage.limits) {
    if (limit.kind === 'dependents-checked') continue;
    if (limit.kind === 'dependents-unchecked') {
      notes.push(`${limit.detail.replace(/\.? First: .*$/, '')}; callers among them are unverified.`);
    } else if (limit.kind === 'out-of-scope') {
      notes.push(`${limit.detail.replace(/\.$/, '')}; those parts are unverified.`);
    } else {
      notes.push(`${limit.detail.replace(/\.$/, '')}; callers reached through them are unverified.`);
    }
  }
  return [...new Set(notes)];
}

export interface AnswerOptions {
  graph?: GraphStore;
  repository: string;
  repositoryPath?: string;
  question: string;
  revision: string;
  merge?: number;
  before?: string;
  path?: string;
  /** A selected file can inform a conversation without filtering out the rest of the repository. */
  focusPath?: string;
  /** Conversational search can also use pinned files even when their symbols have not been indexed. */
  discoverFiles?: boolean;
  impact?: ImpactResult;
  ranker?: RankerChoice;
  rerank?: RankOptions;
  /** Adds semantic matches of embedded code to the candidates; without it candidates are lexical. */
  semantic?: SemanticSearch;
}

const greeting = /^\s*(hi|hello|hey|hiya|howdy|good (morning|afternoon|evening)|thanks|thank you|thx)\b[\s!.,?]*$/i;

/** True for a bare greeting or thanks, which asks nothing about the code. */
export const isGreeting = (question: string) => greeting.test(question);

/**
 * Answers one question from retrieved evidence only. Each sentence names a file and symbol and carries citations
 * that were re-read from the pinned revision; limits on what was verified are listed separately.
 */
export async function answerQuestion(options: AnswerOptions): Promise<ChatAnswer> {
  const { repository, repositoryPath, revision, merge, path, impact, ranker: requested = 'auto' } = options;
  // Every entry point (stream, JSON and tool follow-up) can initiate a hosted search.
  const question = redactByRules(options.question);
  const scope: ChatScope = { repository, revision, ...(merge ? { merge } : {}), ...(path ? { path } : {}) };
  if (isGreeting(question)) {
    const text = 'Hello. Ask about a file, a symbol or what a merge changed, and I will answer from the source with cited lines.';
    return {
      scope,
      question,
      sentences: [{ text, citations: [] }],
      unverified: [],
      citations: [],
      ranker: { requested: requested, used: 'baseline', status: 'ok' },
      actions: [],
      candidates: { retrieved: 0, ranked: 0 },
    };
  }
  const actions: ActionStep[] = [];
  const unverified = coverageNotes(impact, scope);
  if (merge) {
    actions.push({ step: 'impact', outcome: impact?.state === 'available' ? `${impact.findings.length} changed endpoints` : 'unavailable' });
  }

  // A question about a bare revision has no merge to pin a snapshot, so the revision is indexed on first use.
  if (!options.discoverFiles && !merge && options.graph && repositoryPath && !options.graph.findSnapshot({ repository, commit: revision })) {
    await indexRevision({ graph: options.graph, repositoryPath, repository, commit: revision }).catch(() => undefined);
  }

  const [{ items: indexed, poolReason, search }, files] = await Promise.all([
    collectEvidence({ graph: options.graph, repository, repositoryPath, revision, question, impact, path, semantic: semanticFor(options.semantic, requested), includeFileChunks: options.discoverFiles }),
    options.discoverFiles && repositoryPath ? repositoryFileEvidence({ repositoryPath, revision, question, focusPath: options.focusPath }) : [],
  ]);
  const words = chatSearchWords(question);
  const relevant = (item: ChatEvidence) => {
    if (!isChatSourcePath(item.path)) return false;
    if (item.impact || search?.mode === 'hybrid') return true;
    const available = new Set(terms(`${item.path} ${item.name} ${item.text}`));
    return words.some((word) => available.has(word));
  };
  const items = options.discoverFiles ? [...indexed.filter(relevant), ...files] : indexed;
  actions.push({ step: 'retrieve', outcome: `${items.length} candidates${search?.mode === 'hybrid' ? ' (hybrid search)' : ''}${poolReason ? `; ${poolReason}` : ''}` });
  if (poolReason && !items.length) unverified.push(`${poolReason.replace(/\.$/, '')}, so the question could not be checked against the source.`);

  const label = (item: ChatEvidence) => ({ id: item.id, text: `${item.path}\n${item.name}\n${item.text}` });
  const byId = new Map(items.map((item) => [item.id, item]));
  const lexical = baselineOrder(items.map(label), question);
  // Semantic matches arrive in the pool's fused order; fusing it with the keyword order lets them reach the shortlist.
  const ordered = search?.mode === 'hybrid' ? reciprocalRankFusion([lexical, items.filter((item) => item.role === 'match').map((item) => item.id)]) : lexical;
  const anchors = ordered.filter((id) => byId.get(id)!.role === 'changed').slice(0, maxAnchors);
  const discovery = files.slice(0, isRepositoryOverview(question) ? 4 : 2).map((item) => item.id);
  const shortlist = [...new Set([...anchors, ...discovery, ...ordered])].slice(0, maxCandidates);
  // Graph IDs can embed literal paths. The provider only needs a response correlation ID,
  // not our identifiers. Keep original objects locally for exact, revision-pinned citations.
  const candidates = shortlist.map((id, index) => ({ id: String(index), evidence: byId.get(id)! }));
  const ranked = await rank(candidates, question, {
    ranker: requested, describe: ({ evidence }) => redactByRules(label(evidence).text), rerank: options.rerank,
  });
  actions.push({ step: 'rank', outcome: `${ranked.ranker.used} ${ranked.ranker.status}${ranked.ranker.reason ? `: ${ranked.ranker.reason}` : ''}` });
  if (ranked.ranker.status === 'unavailable') {
    unverified.push(`The ${ranked.ranker.requested} ranker was unavailable (${ranked.ranker.reason}); evidence is ordered by keyword match.`);
  }

  // Evidence on a verified impact path precedes keyword matches; the ranker orders each part.
  const rankedItems = ranked.items.map(({ evidence }) => evidence);
  const groups = new Map<string, ChatEvidence[]>();
  for (const item of [...rankedItems.filter((item) => item.impact), ...rankedItems.filter((item) => !item.impact)]) {
    groups.set(item.path, [...(groups.get(item.path) ?? []), item]);
  }

  const citations: Citation[] = [];
  const sentences: AnswerSentence[] = [];
  let unresolved = 0;
  for (const group of [...groups.values()].slice(0, maxGroups)) {
    const parts: string[] = [];
    const ids: number[] = [];
    for (const item of group.slice(0, maxPerGroup)) {
      const source = repositoryPath ? await readSourceRange(repositoryPath, item.revision, item.path, item.startLine, item.endLine) : undefined;
      if (source?.state !== 'ok' || !source.lines.length) {
        unresolved += 1;
        continue;
      }
      const resolved = { ...item, endLine: source.lines.at(-1)!.number };
      const id = citations.length + 1;
      citations.push({
        id,
        path: item.path,
        startLine: item.startLine,
        endLine: resolved.endLine,
        revision: item.revision,
        shortRevision: shortRevision(item.revision),
        symbol: item.name,
        kind: item.kind,
        ...(item.impact ? { impact: { endpoint: item.impact.endpoint, ...(item.impact.dependent ? { dependent: item.impact.dependent } : {}) } } : {}),
      });
      parts.push(describe(resolved));
      ids.push(id);
    }
    if (ids.length) {
      sentences.push({ text: `${parts.join('; ')}. ${ids.map((id) => `[${id}]`).join('')}`, citations: ids });
    }
  }
  actions.push({ step: 'cite', outcome: `${citations.length} citations resolved${unresolved ? `, ${unresolved} dropped` : ''}` });
  if (unresolved) unverified.push(`${unresolved} evidence ${unresolved === 1 ? 'span' : 'spans'} could not be read at the pinned revision and ${unresolved === 1 ? 'was' : 'were'} left out.`);
  if (!sentences.length && !poolReason) {
    unverified.push(
      path
        ? 'No evidence was found in the selected file, and nothing outside that file was searched.'
        : 'No source evidence matched this question in the indexed scope, so it cannot be answered from the source.',
    );
  }
  if (sentences.length && path) unverified.push('Only the selected file was searched; code outside it is not covered.');

  return {
    scope,
    question,
    sentences,
    unverified,
    citations,
    ranker: ranked.ranker,
    actions,
    candidates: { retrieved: items.length, ranked: shortlist.length },
  };
}
