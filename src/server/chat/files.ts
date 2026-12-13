import { posix } from 'node:path';
import { commitPattern, fetchBlobs, fetchLimits, isTreePath, readSourceRange, runGit, streamTreePaths } from '../git/index.ts';
import { classifyPath, fileKind, isCodeKind } from '../indexing/index.ts';
import { terms } from '../retrieval/index.ts';
import type { ChatEvidence } from './evidence.ts';

const entrypoint = /^(?:main|server|app|application|bootstrap|startup|program|manage|asgi|wsgi|entrypoint|index)(?:\.(?:server|client))?(?:\.[^.]+)?$/i;
const primaryEntrypoint = /^(?:main|bootstrap|startup|program|manage|asgi|wsgi|entrypoint)(?:\.|$)/i;
const startupCall = /\b(?:listen|ListenAndServe(?:TLS)?|serve|run_app|uvicorn\.run|SpringApplication\.run|createServer|main)\s*\(/;
const startManifest = /^(?:package\.json|pyproject\.toml|go\.mod|Cargo\.toml|pom\.xml|Gemfile|Procfile|Dockerfile)$/i;
const filler = new Set('a an about after and are at be by can could does explain find for from how in into is it me of on please repo repository show tell that the their there this to use want what when where which who why with would you'.split(' '));
const treeLimits = { limit: 25_000, timeoutMs: 1_000 };
const maxFiles = 6;
const configArea = /(?:^|\/)(?:config(?:uration)?|settings|env)(?:[./_-]|$)/i;
const backendArea = /(?:^|\/)(?:backend|server|api)(?:[./_-]|$)/i;
const frontendArea = /(?:^|\/)(?:frontend|client|ui|web)(?:[./_-]|$)/i;
const commandArea = /(?:^|\/)(?:cmd|bin|commands|console)(?:[./_-]|$)/i;
const auxiliaryArea = /(?:^|\/)(?:scripts|tools|examples|\.storybook)(?:\/|$)/i;
const overviewDoc = /^(?:readme|architecture|overview)(?:[._-]|$)/i;

export const chatSearchWords = (question: string) => [...new Set(terms(question).filter((word) => word.length > 2 && !filler.has(word)))].slice(0, 10);

/** Imported branch heads may have trees only. Fetch a small batch of relevant text files on demand. */
export async function prepareChatFiles(repositoryPath: string, revision: string, paths: string[]) {
  const limits = fetchLimits();
  await fetchBlobs(repositoryPath, paths.map((path) => ({ commit: revision, path })), {
    maxBytes: Math.min(limits.maxBytes, 512 * 1024), maxFiles: Math.min(limits.maxFiles, maxFiles),
  }, AbortSignal.timeout(3_000)).catch(() => undefined);
}

export const isRepositoryOverview = (question: string) => {
  const text = question.trim();
  return /^(?:the )?(?:backend|server|frontend|architecture|startup|entry point)[.!?]*$/i.test(text) ||
    /\b(?:architecture|overview|entry point|startup|boot sequence|how (?:is|are) .+ organized)\b/i.test(text) ||
    /\b(?:server|backend|frontend|application|app)\b.*\b(?:boot|start|startup|organized|work|works|run|runs)\b/i.test(text) ||
    /\b(?:tell me about|explain |describe )\b.*\b(?:the )?(?:server|backend|frontend|application|app|repository|codebase)\b/i.test(text);
};

const isStartupFile = (path: string) => isCodeKind(fileKind(path)) && entrypoint.test(posix.basename(path)) && classifyPath(path) !== 'tests';

/** Leave common credential files outside model discovery and reads. Configuration templates remain useful. */
export function isChatSourcePath(path: string) {
  if (!isTreePath(path)) return false;
  const name = posix.basename(path);
  const template = /\.(?:example|sample|template|dist)$/i.test(name);
  const credential = /^\.env(?:\.|$)|^(?:id_[a-z0-9]+|credentials(?:\.[^.]+)?|secrets?\.(?:json|ya?ml|toml)|\.netrc)$|\.(?:pem|key|p12|pfx|jks)$/i;
  return (template || !credential.test(name)) && !['assets', 'generated'].includes(fileKind(path));
}

interface FileSearch {
  repositoryPath: string;
  revision: string;
  question: string;
  focusPath?: string;
}

interface Match {
  path: string;
  line?: number;
  score: number;
}

/** A bounded Git text search also finds top-level statements and files outside the symbol index. */
async function contentMatches(repositoryPath: string, revision: string, words: string[]) {
  if (!words.length) return new Map<string, { line: number; text: string }>();
  const prefix = `${revision}:`;
  const output = await runGit(repositoryPath, [
    'grep', '-I', '-n', '-z', '--no-textconv', '-m', '1', '-F', '-i', ...words.flatMap((word) => ['-e', word]), revision, '--',
  ], { timeout: 1_200, maxBuffer: 384 * 1024 }).catch((error: { stdout?: Buffer }) => error.stdout);
  const matches = new Map<string, { line: number; text: string }>();
  for (const row of output?.toString('utf8').split('\n') ?? []) {
    const [file, line, text] = row.split('\0');
    if (file.startsWith(prefix) && /^\d+$/.test(line) && text) matches.set(file.slice(prefix.length), { line: Number(line), text });
  }
  return matches;
}

export async function findChatFiles({ repositoryPath, revision, question, focusPath }: FileSearch): Promise<Match[]> {
  if (!commitPattern.test(revision)) return [];
  const overview = isRepositoryOverview(question);
  const words = chatSearchWords(question);
  const backend = /\b(?:backend|server|api)\b/i.test(question);
  const frontend = /\b(?:frontend|client|ui)\b/i.test(question);
  const command = /\b(?:command[- ]line|console|terminal|executable)\b/i.test(question);
  const config = /\b(?:config\w*|settings?|environment|manifest|port)\b/i.test(question);
  const expanded = [...new Set([...words, ...(backend ? ['server', 'listen', 'bootstrap'] : []), ...(config ? ['config', 'settings'] : [])])];
  const [tree, matches] = await Promise.all([
    streamTreePaths(repositoryPath, revision, treeLimits).catch(() => ({ paths: [] as string[] })),
    contentMatches(repositoryPath, revision, expanded),
  ]);
  const keywordScore = (text: string) => {
    const available = new Set(terms(text));
    return expanded.filter((word) => available.has(word)).length;
  };
  const explicitPath = question.toLowerCase();
  const asksAboutTests = /\b(?:tests?|specs?|coverage|fixtures?)\b/i.test(question);
  const candidates: Match[] = [];

  for (const path of new Set([...tree.paths, ...matches.keys()])) {
    if (!isChatSourcePath(path)) continue;
    const name = posix.basename(path);
    const depth = path.split('/').length - 1;
    const group = classifyPath(path);
    const match = matches.get(path);
    const exact = explicitPath.includes(path.toLowerCase()) && (path.includes('/') || name.includes('.'));
    let score = exact ? 30 : 0;
    score += 3 * keywordScore(name) + Math.min(2, keywordScore(path)) + (match ? 2 * keywordScore(match.text) : 0);
    if (overview) {
      if (isStartupFile(path)) {
        score += (primaryEntrypoint.test(name) ? 20 : 11) - Math.min(14, 2 * depth);
        if (/^(?:main|program)\./i.test(name)) score += 7;
        if (backend) score += backendArea.test(path) ? 14 : frontendArea.test(path) ? -8 : 0;
        if (frontend) score += frontendArea.test(path) ? 14 : backendArea.test(path) ? -8 : 0;
        if (command && commandArea.test(path)) score += 14;
        if (auxiliaryArea.test(path)) score -= 12;
      }
      if (group === 'docs' && overviewDoc.test(name)) score += 7 - Math.min(5, depth);
      if (group === 'config' && startManifest.test(name)) score += 5 - Math.min(4, depth);
    }
    if (config && configArea.test(path)) score += 5 - Math.min(3, depth);
    if (config && startManifest.test(name) && /\b(?:package|manifest)\b/i.test(question)) score += 8 - Math.min(6, depth);
    if (path === focusPath) score += overview ? 0 : 3;
    if (!exact && group === 'tests' && !asksAboutTests) score -= 5;
    if (score > 0) candidates.push({ path, line: match?.line, score });
  }

  candidates.sort((left, right) => right.score - left.score || left.path.localeCompare(right.path));
  if (!overview) return candidates.slice(0, maxFiles);

  // Keep a project-level document alongside entry points so the overview can connect the components.
  const documentation = candidates.find(({ path }) => overviewDoc.test(posix.basename(path)) && classifyPath(path) === 'docs');
  const ordered = documentation ? [...new Set([...candidates.slice(0, 2), documentation, ...candidates])] : candidates;
  return ordered.slice(0, maxFiles);
}

export async function repositoryFileEvidence(options: FileSearch): Promise<ChatEvidence[]> {
  const { repositoryPath, revision, question } = options;
  const hits = await findChatFiles(options);
  const overview = isRepositoryOverview(question);
  const candidates = hits.map((hit) => {
    const name = posix.basename(hit.path);
    const startup = overview && isStartupFile(hit.path);
    const start = startup ? 1 : Math.max(1, (hit.line ?? 1) - 5);
    return { ...hit, name, startup, start, end: startup ? 220 : start + 27 };
  });
  const read = ({ path, start, end }: (typeof candidates)[number]) => readSourceRange(repositoryPath, revision, path, start, end);
  const sources = await Promise.all(candidates.map(read));
  const missing = candidates.filter((_, index) => sources[index].state === 'not-found');
  if (missing.length) await prepareChatFiles(repositoryPath, revision, missing.map(({ path }) => path));

  const items: ChatEvidence[] = [];
  for (const [index, hit] of candidates.entries()) {
    const source = sources[index].state === 'not-found' ? await read(hit) : sources[index];
    if (source.state !== 'ok') continue;
    const call = hit.startup ? source.lines.findIndex((line) => startupCall.test(line.text)) : -1;
    const first = call >= 0 ? Math.max(0, call - 5) : 0;
    const lines = source.lines.slice(first, first + 28);
    items.push({
      id: `file:${hit.path}:${lines[0].number}`, name: hit.name, kind: 'file', role: 'discovered', path: hit.path, revision,
      startLine: lines[0].number, endLine: lines.at(-1)!.number, text: lines.map((line) => line.text).join('\n'),
    });
  }
  return items;
}
