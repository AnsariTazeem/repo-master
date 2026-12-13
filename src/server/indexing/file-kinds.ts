import { posix } from 'node:path';
import { isSourcePath } from './source-paths.ts';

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

export const fileKinds = ['code-indexed', 'code-other', 'markup', 'style', 'data', 'docs', 'assets', 'generated'] as const;
/**
 * What a changed file is for analysis. Only the two code kinds have symbols to cover; every other kind is
 * analyzed at file level through the references that point at it.
 */
export type FileKind = (typeof fileKinds)[number];

const codeOtherExtensions = new Set([
  '.kt', '.kts', '.rb', '.php', '.cs', '.c', '.h', '.cc', '.cpp', '.hpp', '.cxx', '.swift', '.scala', '.sh', '.bash', '.zsh',
  '.sql', '.graphql', '.gql', '.proto', '.dart', '.lua', '.pl', '.r', '.ex', '.exs', '.hs', '.clj', '.m', '.mm', '.ps1',
]);
const markupExtensions = new Set(['.html', '.htm', '.vue', '.svelte']);
const styleExtensions = new Set(['.css', '.scss', '.sass', '.less']);
const assetExtensions = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.ico', '.svg', '.tif', '.tiff', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.mov', '.webm', '.wav', '.ogg', '.pdf', '.zip', '.gz', '.tar', '.bin', '.wasm',
]);

/** The file kind of a path. Extension decides first, then the generated and documentation rules of `classifyPath`. */
export function fileKind(path: string): FileKind {
  const group = classifyPath(path);
  if (group === 'changesets') return 'docs';
  if (group === 'generated') return 'generated';
  const extension = posix.extname(path.toLowerCase());
  if (isSourcePath(path)) return 'code-indexed';
  if (codeOtherExtensions.has(extension)) return 'code-other';
  if (styleExtensions.has(extension)) return 'style';
  if (markupExtensions.has(extension)) return 'markup';
  if (assetExtensions.has(extension)) return 'assets';
  if (group === 'docs') return 'docs';
  return 'data';
}

/** True for the kinds with symbols to cover: indexed languages and real languages the indexer does not read. */
export const isCodeKind = (kind: FileKind) => kind === 'code-indexed' || kind === 'code-other';

/** True for text files whose references to other files are read: stylesheets, HTML, and Vue or Svelte components. */
export const isReferenceSource = (path: string) => {
  const kind = fileKind(path);
  return kind === 'style' || kind === 'markup';
};

/** Paths read as text during indexing: sources for symbols, and stylesheets and pages for the files they reference. */
export const isIndexInput = (path: string) => isSourcePath(path) || isReferenceSource(path);

const manifestLike = /(?:^|\/)(?:package\.json|(?:ts|js)config(?:\.[\w-]+)?\.json|composer\.json|deno\.json)$/i;

/**
 * True for changed files other files may point at, so the files near them are indexed to find who does:
 * stylesheets, pages, assets, and data files that code imports (not manifests or CI files).
 */
export function isReferenceTarget(path: string) {
  const kind = fileKind(path);
  if (kind === 'style' || kind === 'markup' || kind === 'assets') return true;
  if (kind !== 'data') return false;
  const extension = posix.extname(path.toLowerCase());
  return ['.json', '.jsonc', '.json5', '.yml', '.yaml', '.toml'].includes(extension) && !manifestLike.test(path) && !/(?:^|\/)\.[^/]+\//.test(path);
}

/** How a kind reads in a sentence about a changed file. */
export const fileKindNames: Record<FileKind, string> = {
  'code-indexed': 'indexed code',
  'code-other': 'code in a language that is not indexed',
  markup: 'page or template',
  style: 'stylesheet',
  data: 'data or configuration file',
  docs: 'documentation file',
  assets: 'asset',
  generated: 'generated file',
};
