import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface PullFixture {
  number: number;
  commits: number;
  mergeCommit?: string;
  baseSha: string;
  headSha: string;
  /** Subjects of the commits submitted on the pull request branch, oldest first. */
  submitted: string[];
  files: string[];
}

/** A local Git repository standing in for a public remote, with one pull request per landing shape. */
export function createLandingRemote() {
  const path = mkdtempSync(join(tmpdir(), 'repo-master-remote-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '0' } }).trim();
  const commit = (file: string, subject: string) => {
    writeFileSync(join(path, file), subject);
    git('add', '--all');
    git('commit', '--quiet', '-m', subject);
    return git('rev-parse', 'HEAD');
  };

  git('init', '--quiet', '--initial-branch=main');
  for (const [key, value] of [
    ['user.name', 'Repo Master fixture'],
    ['user.email', 'fixture@example.invalid'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', '/dev/null'],
    ['uploadpack.allowAnySHA1InWant', 'true'],
    ['uploadpack.allowFilter', 'true'],
  ]) git('config', key, value);

  const base = commit('base.txt', 'Initial commit');
  git('checkout', '--quiet', '-b', 'feature');
  const featureHead = commit('merged.txt', 'Feature work');
  git('checkout', '--quiet', 'main');
  const mainline = commit('mainline.txt', 'Mainline change');
  git('merge', '--quiet', '--no-ff', '-m', 'Merge pull request #1 from acme/feature', 'feature');
  const mergeCommit = git('rev-parse', 'HEAD');
  git('checkout', '--quiet', '-b', 'submitted-squash');
  commit('squash.txt', 'one');
  commit('squash.txt', 'two');
  const squashSubmitted = commit('squash.txt', 'three');
  git('checkout', '--quiet', 'main');
  const squash = commit('squash.txt', 'Add squash file (#2)');
  const rebaseFirst = commit('r1.txt', 'Rebase part one');
  const rebaseLast = commit('r2.txt', 'Rebase part two');
  const unrelated = commit('unrelated.txt', 'Unrelated later change');
  const combined = commit('a4.txt', 'Combined work');

  const pulls: Record<string, PullFixture> = {
    mergeCommit: { number: 1, commits: 1, mergeCommit, baseSha: base, headSha: featureHead, submitted: ['Feature work'], files: ['merged.txt'] },
    squash: { number: 2, commits: 3, mergeCommit: squash, baseSha: mergeCommit, headSha: squashSubmitted, submitted: ['one', 'two', 'three'], files: ['squash.txt'] },
    singleCommit: { number: 6, commits: 1, mergeCommit: squash, baseSha: mergeCommit, headSha: 'a'.repeat(40), submitted: ['Add squash file'], files: ['squash.txt'] },
    rebase: { number: 3, commits: 2, mergeCommit: rebaseLast, baseSha: squash, headSha: 'b'.repeat(40), submitted: ['Rebase part one', 'Rebase part two'], files: ['r1.txt', 'r2.txt'] },
    ambiguous: { number: 4, commits: 2, mergeCommit: combined, baseSha: unrelated, headSha: combined, submitted: ['first', 'second'], files: ['a4.txt'] },
    noMergeCommit: { number: 5, commits: 1, baseSha: mainline, headSha: featureHead, submitted: ['Feature work'], files: ['merged.txt'] },
  };
  const expected = {
    mergeCommit: { before: mainline, landed: mergeCommit, basis: 'merge-commit' },
    squash: { before: mergeCommit, landed: squash, basis: 'squash' },
    singleCommit: { before: mergeCommit, landed: squash, basis: 'squash' },
    rebase: { before: squash, landed: rebaseLast, basis: 'rebase' },
    ambiguous: { before: unrelated, landed: combined, basis: 'submitted-patch' },
    noMergeCommit: { before: base, landed: featureHead, basis: 'submitted-patch' },
  };

  /** GitHub REST routes for every pull request, for use with the mocked fetch. */
  const routes = (owner: string, name: string): Record<string, unknown> => {
    const result: Record<string, unknown> = {};
    const commitRoute = (sha: string) => {
      const parents = git('log', '-1', '--format=%P', sha).split(' ').filter(Boolean);
      const subject = git('log', '-1', '--format=%s', sha);
      result[`/repos/${owner}/${name}/commits/${sha}`] = { sha, parents: parents.map((parent) => ({ sha: parent })), commit: { message: subject } };
    };
    for (const pull of Object.values(pulls)) {
      result[`/repos/${owner}/${name}/pulls/${pull.number}`] = {
        html_url: `https://github.com/${owner}/${name}/pull/${pull.number}`,
        merged_at: `2026-02-0${pull.number}T00:00:00Z`,
        commits: pull.commits,
        merge_commit_sha: pull.mergeCommit,
        base: { sha: pull.baseSha },
        head: { sha: pull.headSha },
      };
      result[`/repos/${owner}/${name}/pulls/${pull.number}/commits?per_page=100`] = pull.submitted.map((subject, index) => ({
        sha: pull.number === 3 ? [rebaseFirst, rebaseLast][index] : String(index + 1).repeat(40),
        parents: [],
        commit: { message: subject },
      }));
      if (pull.mergeCommit) commitRoute(pull.mergeCommit);
    }
    return result;
  };

  return { path, git, pulls, expected, routes, cleanup: () => rmSync(path, { recursive: true, force: true }) };
}
