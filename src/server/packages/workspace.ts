// Reads the package structure of one pinned revision: which packages exist, how large they are and which
// packages depend on which. The listing is streamed and only counts are kept, the result is cached per
// revision, and concurrent requests for the same revision share one read.
import { type FetchLimits, type WantedBlob, fetchBlobs, runGit, streamTreePaths, treeBlobs } from '../git/index.ts';
import { detectPackages, manifestNames, type WorkspacePackage } from './detect.ts';
import { createResolver, importSpecifiers, packageEdges, type PackageEdge, type PackageResolver, type TsconfigInfo } from './resolve.ts';

export interface WorkspaceBudget {
  /** Most files read from the revision's tree. */
  maxFiles: number;
  /** Longest time, in milliseconds, spent listing the tree. */
  timeMs: number;
  /** Limits for fetching manifests and the sample of source files used for import edges. */
  fetch: FetchLimits;
  /** Most source files read per package to find imports between packages. */
  sampleFilesPerPackage: number;
}

export const defaultWorkspaceBudget: WorkspaceBudget = {
  maxFiles: 1_000_000,
  timeMs: 60_000,
  fetch: { maxBytes: 16 * 1024 * 1024, maxFiles: 3000 },
  sampleFilesPerPackage: 3,
};

export interface PackageSummary extends WorkspacePackage {
  fileCount: number;
}

export interface Workspace {
  revision: string;
  packages: PackageSummary[];
  edges: PackageEdge[];
  /** Files counted in the tree. */
  totalFiles: number;
  /** Why the result is incomplete; absent when the whole tree was read. */
  partial?: string;
  resolver: PackageResolver;
}

const maxSampleFiles = 600;
const tsconfigName = /(^|\/)tsconfig(\.[\w-]+)?\.json$/;
const isManifest = (path: string) => manifestNames.includes(path.slice(path.lastIndexOf('/') + 1)) || tsconfigName.test(path);
const sourceFile = /\.(?:[cm]?[jt]sx?|go|py|rs|java|kt)$/;
const depth = (path: string) => path.split('/').length;

/** Text of the named files at a commit that are stored locally; others are left out. */
async function readTexts(repository: string, commit: string, paths: string[]): Promise<Map<string, string>> {
  const ids = await treeBlobs(repository, commit, paths);
  const wanted = [...ids.entries()];
  const texts = new Map<string, string>();
  if (!wanted.length) return texts;
  const output = await runGit(repository, ['cat-file', '--batch'], {
    input: wanted.map(([, id]) => `${id}\n`).join(''),
    maxBuffer: 256 * 1024 * 1024,
    timeout: 60_000,
  });
  let offset = 0;
  for (const [path] of wanted) {
    const end = output.indexOf(0x0a, offset);
    if (end < 0) break;
    const header = output.toString('utf8', offset, end).split(' ');
    offset = end + 1;
    if (header[1] === 'missing') continue;
    const size = Number(header[2]);
    if (size <= 1024 * 1024) texts.set(path, output.toString('utf8', offset, offset + size));
    offset += size + 1;
  }
  return texts;
}

const tokens = (text: string) => text.match(/[\w@./:-]+/g) ?? [];

/** Dependencies named in manifests, as edges between packages. */
function manifestEdges(packages: readonly WorkspacePackage[], texts: ReadonlyMap<string, string>): PackageEdge[] {
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const edges: PackageEdge[] = [];
  for (const pkg of packages) {
    const text = [...texts.entries()]
      .filter(([path]) => path.startsWith(`${pkg.path}/`) && !path.slice(pkg.path.length + 1).includes('/') && !tsconfigName.test(path))
      .map(([, content]) => content)
      .join('\n');
    if (!text) continue;
    const found = new Set<string>();
    for (const token of tokens(text)) {
      const target = byName.get(token);
      if (target && target.path !== pkg.path) found.add(target.path);
    }
    for (const to of found) edges.push({ from: pkg.path, to, weight: 1 });
  }
  return edges;
}

function merge(...lists: PackageEdge[][]): PackageEdge[] {
  const all = new Map<string, PackageEdge>();
  for (const edge of lists.flat()) {
    const key = `${edge.from}\0${edge.to}`;
    const known = all.get(key);
    if (known) known.weight = Math.max(known.weight, edge.weight);
    else all.set(key, { ...edge });
  }
  return [...all.values()].sort((a, b) => (a.from + a.to < b.from + b.to ? -1 : 1));
}

async function read(repository: string, revision: string, budget: WorkspaceBudget): Promise<Workspace> {
  const listing = await streamTreePaths(repository, revision, { limit: budget.maxFiles, timeoutMs: budget.timeMs });
  const paths = listing.paths;
  const partial =
    listing.stoppedBy === 'files'
      ? `The repository has more than ${budget.maxFiles} files; only the first ${budget.maxFiles} were read.`
      : listing.stoppedBy === 'time'
        ? `Listing the files took longer than ${Math.round(budget.timeMs / 1000)} seconds; ${paths.length} files were read.`
        : undefined;

  // Manifests are small; fetch them, shallowest first, within the fetch limits.
  const manifests = paths.filter(isManifest).sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1));
  const manifestReport = await fetchBlobs(repository, manifests.map((path) => ({ commit: revision, path })), budget.fetch).catch(() => undefined);
  const texts = await readTexts(repository, revision, manifests);
  const detected = await detectPackages({ paths, read: async (path) => texts.get(path) });
  const tsconfigs: TsconfigInfo[] = [...texts.entries()]
    .filter(([path]) => tsconfigName.test(path))
    .map(([path, text]) => ({ directory: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '', text }));
  const resolver = createResolver(detected, tsconfigs);

  // File counts per package: each path is attributed to its deepest package.
  const counts = new Map<string, number>();
  const samples = new Map<string, string[]>();
  for (const path of paths) {
    const owner = resolver.packageOf(path);
    if (!owner) continue;
    counts.set(owner.path, (counts.get(owner.path) ?? 0) + 1);
    if (sourceFile.test(path)) (samples.get(owner.path) ?? samples.set(owner.path, []).get(owner.path)!).push(path);
  }

  // Imports between packages, read from a few shallow source files of each package.
  const sampled: WantedBlob[] = [];
  for (const files of samples.values()) {
    files.sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1));
    for (const path of files.slice(0, budget.sampleFilesPerPackage)) if (sampled.length < maxSampleFiles) sampled.push({ commit: revision, path });
  }
  await fetchBlobs(repository, sampled, budget.fetch).catch(() => undefined);
  const sources = await readTexts(repository, revision, sampled.map((item) => item.path));
  const edges = merge(
    manifestEdges(detected, texts),
    packageEdges([...sources.entries()].map(([path, text]) => ({ path, text })), resolver),
  );

  const skipped = manifestReport?.skipped.length ?? 0;
  return {
    revision,
    packages: detected.map((pkg) => ({ ...pkg, fileCount: counts.get(pkg.path) ?? 0 })),
    edges,
    totalFiles: paths.length,
    ...(partial ? { partial } : skipped ? { partial: `${skipped} manifest files could not be fetched within the limits, so some packages or dependencies may be missing.` } : {}),
    resolver,
  };
}

const cache = new Map<string, Promise<Workspace>>();
const maxCached = 6;

/** The workspace of a revision; cached per repository and revision, with concurrent reads shared. */
export function loadWorkspace(repository: string, revision: string, budget: WorkspaceBudget = defaultWorkspaceBudget): Promise<Workspace> {
  const key = `${repository}\0${revision}\0${budget.maxFiles}\0${budget.timeMs}`;
  const known = cache.get(key);
  if (known) {
    cache.delete(key);
    cache.set(key, known);
    return known;
  }
  const running = read(repository, revision, budget);
  cache.set(key, running);
  running.catch(() => {
    if (cache.get(key) === running) cache.delete(key);
  });
  while (cache.size > maxCached) cache.delete(cache.keys().next().value!);
  return running;
}

/** Forgets cached workspaces of a repository, for example after its Git data was removed. */
export function forgetWorkspaces(repository?: string) {
  for (const key of [...cache.keys()]) if (!repository || key.startsWith(`${repository}\0`)) cache.delete(key);
}

/** The packages that depend on the given packages, directly or through other packages. */
export function dependentPackages(workspace: Pick<Workspace, 'edges'>, seeds: readonly string[], levels = 2): string[] {
  const reverse = new Map<string, string[]>();
  for (const { from, to } of workspace.edges) (reverse.get(to) ?? reverse.set(to, []).get(to)!).push(from);
  const seen = new Set(seeds);
  let frontier = [...seeds];
  for (let level = 0; level < levels && frontier.length; level += 1) {
    const next: string[] = [];
    for (const path of frontier) {
      for (const from of reverse.get(path) ?? []) {
        if (seen.has(from)) continue;
        seen.add(from);
        next.push(from);
      }
    }
    frontier = next;
  }
  return [...seen].filter((path) => !seeds.includes(path)).sort();
}
