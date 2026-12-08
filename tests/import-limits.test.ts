import { rejects, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import type { GithubClient } from '../src/server/repositories/github.ts';
import { createImportService, parseAllowedOwners, type ImportLimits } from '../src/server/jobs/import-service.ts';
import { RequestError } from '../src/server/repositories/repository-url.ts';
import { openStore } from '../src/server/store/store.ts';

function setup(context: { after(fn: () => void): void }, limits: ImportLimits) {
  const store = openStore(':memory:', []);
  context.after(() => store.close());
  const github = {
    repository: async (owner: string, name: string) => ({ owner, name, defaultBranch: 'main' }),
    branchExists: async () => true,
  } as unknown as GithubClient;
  const importer = { kick() {} } as never;
  const service = createImportService({ store, github, importer, limits });
  return { store, submit: (path: string) => service.submit({ url: `https://github.com/${path}` }) };
}

const refused = (status: number) => (error: unknown) => error instanceof RequestError && error.status === status;

test('accepts any owner when the allowlist is empty', async (context) => {
  const { submit } = setup(context, { allowedOwners: [] });
  strictEqual((await submit('anyone/app')).id, 'anyone/app');
});

test('refuses owners outside the allowlist regardless of letter case', async (context) => {
  const { submit, store } = setup(context, { allowedOwners: parseAllowedOwners(' Acme , tools ') });
  strictEqual((await submit('ACME/app')).id, 'ACME/app');
  await rejects(submit('stranger/app'), refused(403));
  strictEqual(store.repositories().length, 1);
});

test('refuses a new repository at the cap but still refreshes a known one', async (context) => {
  const { submit, store } = setup(context, { maxRepositories: 2 });
  await submit('acme/one');
  await submit('acme/two');
  await rejects(submit('acme/three'), (error) => refused(507)(error) && /limit of 2 repositories/.test((error as Error).message));
  strictEqual((await submit('acme/two')).id, 'acme/two');
  strictEqual(store.repositories().length, 2);
});
