import { posix } from 'node:path';
import { isSourcePath } from '../../indexing/index.ts';

export const groupIds = ['source', 'tests', 'docs', 'config', 'changesets', 'generated', 'other'] as const;
export type GroupId = (typeof groupIds)[number];

export const groupLabels: Record<GroupId, string> = {
  source: 'Source',
  tests: 'Tests',
  docs: 'Docs',
  config: 'Config / CI',
  changesets: 'Changesets',
  generated: 'Generated',
  other: 'Other',
};

const lockfiles = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json', 'bun.lockb', 'bun.lock', 'cargo.lock',
  'go.sum', 'poetry.lock', 'pipfile.lock', 'gemfile.lock', 'composer.lock', 'packages.lock.json',
]);
const generatedSuffixes = ['.snap', '.min.js', '.min.css', '.map', '.pb.go', '.pb.ts', '.g.dart'];
const generatedMarkers = ['.generated.', '_generated.', '.gen.', '_gen.'];
const generatedDirectories = ['dist', 'build', 'generated', '__generated__', 'node_modules', '__snapshots__'];
const testDirectories = ['test', 'tests', '__tests__', '__mocks__', '__fixtures__', 'spec', 'specs', 'e2e', 'cypress', 'testdata'];
const docDirectories = ['docs', 'doc', 'documentation'];
const docExtensions = ['.md', '.mdx', '.rst', '.adoc', '.txt'];
const configExtensions = ['.json', '.jsonc', '.json5', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.properties', '.lock'];
const configNames = ['dockerfile', 'makefile', 'procfile', 'jenkinsfile', 'codeowners', 'package.json'];
const configDirectories = ['.github', '.circleci', '.gitlab', '.buildkite', '.husky', '.vscode', '.devcontainer'];
const sourceExtensions = [
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.go', '.py', '.rs', '.java', '.kt', '.kts', '.rb', '.php',
  '.cs', '.c', '.h', '.cc', '.cpp', '.hpp', '.swift', '.scala', '.vue', '.svelte', '.css', '.scss', '.sass', '.less',
  '.html', '.sh', '.sql', '.graphql', '.gql', '.proto',
];

const testFileName = /(?:\.|_|-)(?:test|spec)\.[^.]+$|^test_.+\.py$|_test\.(?:go|py|rb|rs)$|(?:Tests?|Spec)\.(?:java|kt|cs|swift|scala)$/;

/** The first matching group in a fixed order, so every path belongs to exactly one group. */
export function classifyPath(path: string): GroupId {
  const segments = path.split('/');
  const name = segments[segments.length - 1];
  const lowerName = name.toLowerCase();
  const directories = segments.slice(0, -1).map((segment) => segment.toLowerCase());
  const extension = posix.extname(lowerName);

  if (directories[0] === '.changeset' || directories.includes('.changeset')) return 'changesets';
  if (
    lockfiles.has(lowerName) ||
    generatedSuffixes.some((suffix) => lowerName.endsWith(suffix)) ||
    generatedMarkers.some((marker) => lowerName.includes(marker)) ||
    directories.some((directory) => generatedDirectories.includes(directory))
  ) {
    return 'generated';
  }
  if (testFileName.test(name) || directories.some((directory) => testDirectories.includes(directory))) return 'tests';
  if (directories.some((directory) => docDirectories.includes(directory)) && docExtensions.includes(extension)) return 'docs';
  if (docExtensions.includes(extension) || /^(?:readme|changelog|license|contributing|authors|notice)(?:\.|$)/.test(lowerName)) return 'docs';
  if (directories.some((directory) => docDirectories.includes(directory))) return 'docs';
  if (
    directories.some((directory) => configDirectories.includes(directory)) ||
    configNames.includes(lowerName) ||
    lowerName.startsWith('dockerfile') ||
    lowerName.startsWith('docker-compose') ||
    /\.config\.[cm]?[jt]s$/.test(lowerName) ||
    (!directories.length && lowerName.startsWith('.') && !sourceExtensions.includes(extension)) ||
    configExtensions.includes(extension)
  ) {
    return 'config';
  }
  if (sourceExtensions.includes(extension)) return 'source';
  return 'other';
}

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
  /** `language` when the indexer does not read the language, `index` when a readable file has no index entry. */
  cause: 'language' | 'index';
}

export interface CoverageInput {
  changedFiles: number;
  sourceFiles: number;
  /** Source files whose symbols were read from the index. */
  analyzedFiles: number;
  unanalyzed: readonly UnanalyzedSource[];
  /** Languages of the files whose symbols were analyzed. */
  analyzedLanguages?: readonly string[];
}

export interface CoverageStatement {
  state: 'full' | 'partial' | 'missing';
  sentence: string;
}

const files = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;
const sourceFiles = (count: number) => `${count} changed source ${count === 1 ? 'file' : 'files'}`;

function describeGap(gap: UnanalyzedSource) {
  return gap.cause === 'language'
    ? `${gap.language} symbol coverage is unavailable (${files(gap.count)})`
    : `${files(gap.count)} of ${gap.language} had no index entry`;
}

/** One sentence that says what was analyzed for symbols and what was not. */
export function coverageStatement(input: CoverageInput): CoverageStatement {
  const listed =
    input.changedFiles === 1
      ? 'The 1 changed file is listed from the Git comparison.'
      : `All ${files(input.changedFiles)} are listed from the Git comparison.`;
  if (input.sourceFiles === 0) {
    return { state: 'full', sentence: `No source files changed, so there were no symbols to analyze. ${listed}` };
  }
  const gaps = [...input.unanalyzed].sort((left, right) => (left.language < right.language ? -1 : left.language > right.language ? 1 : 0));
  const missing = gaps.map(describeGap).join('; ');
  if (input.analyzedFiles <= 0) {
    return { state: 'missing', sentence: `No symbols were analyzed: ${missing || 'no index is available'}. ${listed}` };
  }
  const languages = [...new Set(input.analyzedLanguages ?? [])].sort();
  const named = languages.length ? ` Languages analyzed: ${languages.join(', ')}.` : '';
  if (input.analyzedFiles >= input.sourceFiles && !gaps.length) {
    return { state: 'full', sentence: `Analyzed symbols in all ${sourceFiles(input.sourceFiles)}.${named} ${listed}` };
  }
  return {
    state: 'partial',
    sentence: `Analyzed symbols in ${input.analyzedFiles} of ${sourceFiles(input.sourceFiles)}.${named} Not analyzed: ${missing}. ${listed}`,
  };
}
