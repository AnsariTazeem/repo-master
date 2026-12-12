import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GithubClient, MergedPull } from '../../src/server/repositories/github.ts';

/** A local Git repository where every merged pull request landed as one squash commit on `main`. */
export function createManyPullsRemote(count: number) {
  const path = mkdtempSync(join(tmpdir(), 'repo-master-many-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  git('init', '--quiet', '--initial-branch=main');
  for (const [key, value] of [
    ['user.name', 'Repo Master fixture'],
    ['user.email', 'fixture@example.invalid'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', '/dev/null'],
    ['uploadpack.allowAnySHA1InWant', 'true'],
    ['uploadpack.allowFilter', 'true'],
  ]) git('config', key, value);
  const commits = new Map<number, { sha: string; parent: string }>();
  writeFileSync(join(path, 'README.md'), 'root\n');
  git('add', '--all');
  git('commit', '--quiet', '-m', 'Initial commit');
  for (let number = 1; number <= count; number += 1) {
    const parent = git('rev-parse', 'HEAD');
    writeFileSync(join(path, `file-${number}.txt`), `change ${number}\n`);
    git('add', '--all');
    git('commit', '--quiet', '-m', `Change ${number} (#${number})`);
    commits.set(number, { sha: git('rev-parse', 'HEAD'), parent });
  }
  const mergedAt = (number: number) => new Date(Date.UTC(2026, 0, 1, 0, number)).toISOString();
  const pulls: MergedPull[] = [...commits].map(([number, { sha }]) => ({ number, mergedAt: mergedAt(number), mergeCommitSha: sha, title: `Change ${number}` }));

  /** A GitHub client over these pull requests that reports how many calls run at the same time. */
  const github = (options: { delayMs?: number; listing?: () => Promise<void> } = {}) => {
    const stats = { inFlight: 0, peak: 0, pullCalls: [] as number[] };
    const track = async <T>(work: () => T): Promise<T> => {
      stats.inFlight += 1;
      stats.peak = Math.max(stats.peak, stats.inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs ?? 5));
        return work();
      } finally {
        stats.inFlight -= 1;
      }
    };
    const client: GithubClient = {
      repository: async (owner, name) => ({ owner, name, defaultBranch: 'main' }),
      branchExists: async () => true,
      mergedPulls: async (_owner, _name, _branch, limit) => {
        await options.listing?.();
        return [...pulls].sort((a, b) => b.mergedAt.localeCompare(a.mergedAt)).slice(0, limit);
      },
      pull: (_owner, _name, number) =>
        track(() => {
          stats.pullCalls.push(number);
          const found = commits.get(number)!;
          return { number, url: '', mergedAt: mergedAt(number), commits: 1, mergeCommit: found.sha, baseSha: found.parent, headSha: found.sha };
        }),
      commit: (_owner, _name, revision) =>
        track(() => {
          const found = [...commits.values()].find((item) => item.sha === revision)!;
          return { sha: revision, parents: [found.parent], subject: '' };
        }),
      pullCommits: async () => [],
    };
    return { client, stats };
  };

  return { path, git, commits, pulls, github, head: () => git('rev-parse', 'main'), cleanup: () => rmSync(path, { recursive: true, force: true }) };
}
