// Read-only tools the chat model may call. Each is scoped to the visitor's repository and revision, and each
// result is size-capped. Code spans a tool returns become numbered citations the answer can refer to as [n].
import { buildOverviewReport, type ImpactResult } from '../analysis/index.ts';
import { commitPattern, readSourceRange } from '../git/index.ts';
import type { MergeRecord, RepositoryRecord } from '../repositories/index.ts';
import type { ChatToolSpec } from '../sie/index.ts';
import type { GraphStore } from '../indexing/index.ts';
import { answerQuestion, shortRevision, type AnswerOptions, type Citation } from './answer.ts';
import { findChatFiles, isChatSourcePath, prepareChatFiles } from './files.ts';
import { redactByRules } from './screen.ts';

export const maxToolRounds = 4;
const maxSnippetLines = 40;
const maxReadLines = 80;
const maxSnippets = 4;
const maxResultChars = 2200;

export const toolSpecs: ChatToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'find_files',
      description: 'Find repository paths by name or topic, including documentation, configuration and startup files. Use read_source to inspect a result.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'A file name, path, or topic to locate' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_code',
      description: 'Search the repository source for code relevant to a query. Returns numbered snippets.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'What to look for' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_source',
      description: 'Read a line range of one file at the pinned revision (at most 80 lines).',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } },
        required: ['path', 'start_line', 'end_line'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_impact',
      description: 'List the changed symbols of the selected pull request and the code that depends on them.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_merges',
      description: 'Search merged pull requests of this repository by title, author or number.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_merge_overview',
      description: 'Summarise which files a merged pull request changed, grouped by kind.',
      parameters: { type: 'object', properties: { number: { type: 'integer', description: 'Pull request number' } }, required: ['number'] },
    },
  },
];

export interface ToolScope {
  /** Server-owned policy for model-selected comparison overviews. */
  strictComparisonReads?: boolean;
  repository: RepositoryRecord;
  repositoryId: string;
  repositoryPath?: string;
  gitRoot?: string;
  graph?: GraphStore;
  revision: string;
  merge?: MergeRecord;
  path?: string;
  impact?: () => Promise<ImpactResult | undefined>;
  search: Pick<AnswerOptions, 'ranker' | 'rerank' | 'semantic'>;
}

/** Numbers the code spans shown to the model so that `[n]` in an answer maps to one citation object. */
export function createCitations(initial: Citation[] = []) {
  const list = [...initial];
  const find = (revision: string, path: string, start: number, end: number) =>
    list.find((citation) => citation.revision === revision && citation.path === path && citation.startLine === start && citation.endLine === end);
  return {
    list,
    add(entry: Omit<Citation, 'id' | 'shortRevision'>): Citation {
      const known = find(entry.revision, entry.path, entry.startLine, entry.endLine);
      if (known) return known;
      const citation: Citation = { ...entry, id: list.length + 1, shortRevision: shortRevision(entry.revision) };
      list.push(citation);
      return citation;
    },
  };
}
export type CitationList = ReturnType<typeof createCitations>;

export async function snippetText(repositoryPath: string | undefined, citation: Citation, maxLines = maxSnippetLines) {
  if (!repositoryPath || !isChatSourcePath(citation.path)) return undefined;
  const end = Math.min(citation.endLine, citation.startLine + maxLines - 1);
  const source = await readSourceRange(repositoryPath, citation.revision, citation.path, citation.startLine, end);
  return source.state === 'ok' ? redactByRules(source.lines.map((line) => line.text).join('\n')) : undefined;
}

const cap = (text: string) => {
  const safe = redactByRules(text);
  return safe.length > maxResultChars ? `${safe.slice(0, maxResultChars)}\n…(truncated)` : safe;
};
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const short = (text: string, length = 48) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

export interface ToolOutcome {
  /** Text handed back to the model. */
  content: string;
  /** One short line shown to the visitor. */
  label: string;
}

const isExactComparisonPin = (value: unknown): value is string =>
  typeof value === 'string' && (value.length === 40 || value.length === 64) && commitPattern.test(value);

const asInteger = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) ? value : typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : undefined);

/** Only echo supported arguments; decode strings before masking, even when the incoming JSON used escapes. */
export function toolTranscriptArguments(name: string, raw: string): string {
  const spec = toolSpecs.find((tool) => tool.function.name === name);
  if (!spec) return '{}';
  try {
    const args: unknown = JSON.parse(raw);
    if (!args || typeof args !== 'object' || Array.isArray(args)) return '{}';
    const allowed = (spec.function.parameters as { properties: Record<string, { type: string }> }).properties;
    const safe: Record<string, string | number> = {};
    for (const [key, { type }] of Object.entries(allowed)) {
      const value: unknown = (args as Record<string, unknown>)[key];
      if (typeof value === 'string') safe[key] = redactByRules(value);
      else if (type === 'integer' && typeof value === 'number' && Number.isSafeInteger(value)) {
        // These fields are PR and line indices. Do not forward out-of-range numeric values.
        if (value > 0 && value < 1_000_000_000) safe[key] = value;
      }
    }
    return JSON.stringify(safe);
  } catch {
    return '{}';
  }
}

/** Runs one tool call. Unknown tools and bad arguments come back as text for the model, never as exceptions. */
export async function runTool(name: string, rawArguments: string, scope: ToolScope, citations: CitationList): Promise<ToolOutcome> {
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(rawArguments || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
  } catch {
    return { label: `Could not run ${name}`, content: 'The tool arguments were not valid JSON.' };
  }
  const queryText = () => (typeof args.query === 'string' ? redactByRules(args.query).trim().slice(0, 300) : '');

  if (name === 'find_files') {
    const query = queryText();
    const options = scope.repositoryPath && query ? { repositoryPath: scope.repositoryPath, revision: scope.revision, question: query, focusPath: scope.path } : undefined;
    const matches = options ? await findChatFiles(options) : [];
    return { label: `Looked for files about ${short(query || 'this repository')}`, content: matches.map(({ path, line }) => `- ${path}${line ? ` near line ${line}` : ''}`).join('\n') || 'No matching files were found.' };
  }

  if (name === 'search_code') {
    const query = queryText();
    if (!query) return { label: 'Searched code', content: 'A query is required.' };
    const result = await answerQuestion({
      graph: scope.graph, repository: scope.repositoryId, repositoryPath: scope.repositoryPath, question: query, revision: scope.revision,
      merge: scope.merge?.number, before: scope.merge?.before, focusPath: scope.path, discoverFiles: true, ...scope.search,
    });
    const blocks: string[] = [];
    for (const found of result.citations.slice(0, maxSnippets)) {
      const body = await snippetText(scope.repositoryPath, found);
      if (!body) continue;
      const citation = citations.add({ ...found });
      blocks.push(`[${citation.id}] ${citation.path}:${citation.startLine}-${citation.endLine}\n${body}`);
    }
    return { label: `Searched code for ${short(query)}`, content: blocks.length ? cap(blocks.join('\n\n')) : 'No matching code was found.' };
  }

  if (name === 'read_source') {
    const path = typeof args.path === 'string' && args.path.length <= 300 ? args.path.trim() : '';
    const start = asInteger(args.start_line);
    const requestedEnd = asInteger(args.end_line);
    if (!path || !isChatSourcePath(path) || !start || !requestedEnd || requestedEnd < start) {
      return { label: 'Read source', content: 'A repository path and a valid line range are required.' };
    }
    const end = Math.min(requestedEnd, start + maxReadLines - 1);
    let source = scope.repositoryPath ? await readSourceRange(scope.repositoryPath, scope.revision, path, start, end) : undefined;
    if (scope.repositoryPath && source?.state === 'not-found') {
      await prepareChatFiles(scope.repositoryPath, scope.revision, [path]);
      source = await readSourceRange(scope.repositoryPath, scope.revision, path, start, end);
    }
    const label = `Read ${baseName(path)} ${start}-${end}`;
    if (source?.state !== 'ok' || !source.lines.length) return { label, content: 'That file or line range could not be read at this revision.' };
    const last = source.lines.at(-1)!.number;
    const citation = citations.add({ path, startLine: start, endLine: last, revision: scope.revision, symbol: baseName(path), kind: 'file' });
    return { label: `Read ${baseName(path)} ${start}-${last}`, content: cap(`[${citation.id}] ${path}:${start}-${last}\n${redactByRules(source.lines.map((line) => line.text).join('\n'))}`) };
  }

  if (name === 'get_impact') {
    if (!scope.merge) return { label: 'Checked impact paths', content: 'No pull request is selected, so there are no impact paths.' };
    const impact = await scope.impact?.();
    const label = `Checked impact paths for PR #${scope.merge.number}`;
    if (impact?.state !== 'available') return { label, content: 'Impact analysis is unavailable for this pull request.' };
    const lines = impact.findings.slice(0, 12).map((finding) => {
      const dependents = finding.dependents.slice(0, 5).map((dependent) => `${dependent.node.name} (${dependent.node.path}, ${dependent.hops} hop${dependent.hops === 1 ? '' : 's'})`);
      return `- ${finding.changed.name} in ${finding.changed.path} changed${dependents.length ? `; depended on by ${dependents.join(', ')}` : '; no dependents found'}`;
    });
    return { label, content: cap(lines.join('\n') || 'No changed symbols were found.') };
  }

  if (name === 'list_merges') {
    const query = queryText().toLowerCase();
    const found = scope.repository.merges
      .filter((merge) => !query || `#${merge.number} ${merge.title ?? ''} ${merge.author ?? ''}`.toLowerCase().includes(query.replace(/^#/, '#')) || String(merge.number) === query.replace(/^#/, ''))
      .slice(-10)
      .reverse();
    const lines = found.map((merge) => `- #${merge.number} ${merge.title ?? 'Untitled'}${merge.author ? ` by ${merge.author}` : ''}${merge.mergedAt ? ` (${merge.mergedAt.slice(0, 10)})` : ''}`);
    return { label: `Searched merged PRs for ${short(query || 'recent')}`, content: lines.join('\n') || 'No merged pull request matched.' };
  }

  if (name === 'get_merge_overview') {
    const number = asInteger(args.number) ?? scope.merge?.number;
    const merge = scope.repository.merges.find((candidate) => candidate.number === number);
    if (!merge) return { label: 'Read PR overview', content: 'Unknown pull request.' };
    if (scope.strictComparisonReads && ((merge.status !== 'ready' && merge.status !== 'partial') ||
      !isExactComparisonPin(merge.before) || !isExactComparisonPin(merge.landed))) {
      return { label: 'Read PR overview', content: 'The overview is unavailable for this pull request.' };
    }
    const overview = await buildOverviewReport(scope.repository, merge, { gitRoot: scope.gitRoot, graph: scope.graph });
    const label = `Read overview of PR #${merge.number}`;
    if (overview.state !== 'available') return { label, content: 'The overview is unavailable for this pull request.' };
    const lines = [`${merge.title ?? `PR #${merge.number}`}: ${overview.changedFiles} changed files`];
    for (const group of overview.groups) lines.push(`- ${group.label} (${group.count}): ${group.files.slice(0, 8).map((file) => file.path).join(', ')}`);
    return { label, content: cap(lines.join('\n')) };
  }

  return { label: `Could not run ${short(name, 30)}`, content: 'Unknown tool.' };
}
