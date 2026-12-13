import { posix } from 'node:path';
import { classifyPath, groupIds, groupLabels, isSourcePath, type FileKind, type GroupId } from '../../indexing/index.ts';

export { classifyPath, groupIds, groupLabels };
export type { GroupId };

export interface GroupedFile {
  status: string;
  path: string;
}

export interface FileGroup<File extends GroupedFile = GroupedFile> {
  id: GroupId;
  label: string;
  count: number;
  files: File[];
}

/** Non-empty groups in reading order. Files keep path order inside a group. */
export function groupFiles<File extends GroupedFile>(files: readonly File[]): FileGroup<File>[] {
  const byGroup = new Map<GroupId, File[]>();
  for (const file of [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))) {
    const id = classifyPath(file.path);
    byGroup.set(id, [...(byGroup.get(id) ?? []), file]);
  }
  return groupIds
    .filter((id) => byGroup.has(id))
    .map((id) => ({ id, label: groupLabels[id], count: byGroup.get(id)!.length, files: byGroup.get(id)! }));
}

const languageNames: Record<string, string> = {
  '.go': 'Go', '.py': 'Python', '.rs': 'Rust', '.java': 'Java', '.kt': 'Kotlin', '.kts': 'Kotlin', '.rb': 'Ruby',
  '.php': 'PHP', '.cs': 'C#', '.c': 'C', '.h': 'C', '.cc': 'C++', '.cpp': 'C++', '.hpp': 'C++', '.swift': 'Swift',
  '.scala': 'Scala', '.js': 'JavaScript', '.jsx': 'JavaScript', '.mjs': 'JavaScript', '.cjs': 'JavaScript',
  '.vue': 'Vue', '.svelte': 'Svelte', '.css': 'CSS', '.scss': 'SCSS', '.sass': 'Sass', '.less': 'Less', '.html': 'HTML',
  '.sh': 'Shell', '.sql': 'SQL', '.graphql': 'GraphQL', '.gql': 'GraphQL', '.proto': 'Protocol Buffers', '.md': 'Markdown', '.mdx': 'Markdown', '.json': 'JSON', '.yml': 'YAML', '.yaml': 'YAML',
};

/** Language name for a source path. */
export function sourceLanguage(path: string) {
  const extension = posix.extname(path).toLowerCase();
  if (isSourcePath(path)) return languageNames[extension] ?? 'TypeScript';
  return languageNames[extension] ?? (extension ? extension.slice(1).toUpperCase() : 'Unrecognized');
}

export interface UnanalyzedSource {
  language: string;
  count: number;
}

export interface CoverageInput {
  changedFiles: number;
  /** Changed files with symbols the indexer reads. */
  sourceFiles: number;
  /** Source files whose symbols were read from the index. */
  analyzedFiles: number;
  /** Source files that have no index entry. */
  unanalyzed: readonly UnanalyzedSource[];
  /** Languages of the files whose symbols were analyzed. */
  analyzedLanguages?: readonly string[];
  /** Languages of changed code the indexer does not read, with their file counts. */
  listedLanguages?: readonly UnanalyzedSource[];
  /** Changed files without symbols, by kind. */
  fileLevel?: Partial<Record<FileKind, number>>;
}

export interface CoverageStatement {
  /** `full` when every symbol-bearing file was analyzed, `file-level` when some are listed by file only, `missing` when no index was available. */
  state: 'full' | 'file-level' | 'missing';
  sentence: string;
}

const files = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;
const sourceFiles = (count: number) => `${count} changed source ${count === 1 ? 'file' : 'files'}`;
const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const kindPlurals: Partial<Record<FileKind, [string, string]>> = {
  markup: ['page or template', 'pages and templates'],
  style: ['stylesheet', 'stylesheets'],
  data: ['data or config file', 'data and config files'],
  docs: ['doc', 'docs'],
  assets: ['asset', 'assets'],
  generated: ['generated file', 'generated files'],
};

/** One neutral sentence on what was analyzed for each kind of changed file. */
export function coverageStatement(input: CoverageInput): CoverageStatement {
  const parts: string[] = [];
  let state: CoverageStatement['state'] = 'full';
  const language = [...(input.unanalyzed ?? [])].sort((left, right) => compareText(left.language, right.language));
  const missing = language.map((gap) => `${files(gap.count)} of ${gap.language} had no index entry`).join('; ');
  const named = [...new Set(input.analyzedLanguages ?? [])].sort();
  const tail = named.length ? ` Languages analyzed: ${named.join(', ')}.` : '';
  if (input.sourceFiles === 0) parts.push('No indexed source files changed, so there were no symbols to analyze.');
  else if (input.analyzedFiles <= 0) {
    state = 'missing';
    parts.push(`No symbols were analyzed: ${missing || 'no index is available'}.`);
  } else if (input.analyzedFiles >= input.sourceFiles) parts.push(`Analyzed symbols in all ${sourceFiles(input.sourceFiles)}.${tail}`);
  else {
    state = 'file-level';
    parts.push(`Analyzed symbols in ${input.analyzedFiles} of ${sourceFiles(input.sourceFiles)}.${tail} ${missing ? `${missing[0].toUpperCase()}${missing.slice(1)}; listed at file level.` : ''}`.trimEnd());
  }
  const listed = [...(input.listedLanguages ?? [])].sort((left, right) => compareText(left.language, right.language));
  if (listed.length) {
    state = state === 'missing' ? state : 'file-level';
    parts.push(`Listed at file level: ${listed.map((entry) => `${entry.language} (${files(entry.count)})`).join(', ')}.`);
  }
  const kinds = (Object.keys(kindPlurals) as FileKind[]).filter((kind) => (input.fileLevel?.[kind] ?? 0) > 0);
  if (kinds.length) {
    const total = kinds.reduce((sum, kind) => sum + input.fileLevel![kind]!, 0);
    const named = kinds.map((kind) => `${input.fileLevel![kind]} ${kindPlurals[kind]![input.fileLevel![kind] === 1 ? 0 : 1]}`).join(', ');
    parts.push(`${files(total)} changed without symbols (${named}); they are listed at file level.`);
  }
  parts.push(input.changedFiles === 1 ? 'The 1 changed file is listed from the Git comparison.' : `All ${files(input.changedFiles)} are listed from the Git comparison.`);
  return { state, sentence: parts.join(' ') };
}
