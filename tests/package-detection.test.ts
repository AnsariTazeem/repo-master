import { deepStrictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { detectPackages, matchDirectories, type WorkspacePackage } from '../src/server/packages/detect.ts';

async function detect(files: Record<string, string>): Promise<Array<[string, string, string]>> {
  const found = await detectPackages({ paths: Object.keys(files), read: async (path) => files[path] });
  return found.map((pkg: WorkspacePackage) => [pkg.path, pkg.name, pkg.kind]);
}

test('package.json workspaces with negation and object form', async () => {
  deepStrictEqual(
    await detect({
      'package.json': JSON.stringify({ workspaces: ['packages/*', '!packages/skip', 'apps/**'] }),
      'packages/a/package.json': '{"name":"@x/a"}',
      'packages/skip/package.json': '{"name":"skip"}',
      'apps/web/deep/package.json': '{"name":"web"}',
    }),
    [['apps/web/deep', 'web', 'npm'], ['packages/a', '@x/a', 'npm']],
  );
  deepStrictEqual(
    await detect({ 'package.json': '{"workspaces":{"packages":["libs/*"]}}', 'libs/one/package.json': '{}' }),
    [['libs/one', 'one', 'npm']],
  );
});

test('pnpm-workspace.yaml packages', async () => {
  deepStrictEqual(
    await detect({
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - \"!**/test/**\"\n  - tools/* # tools\nother: 1\n",
      'packages/core/package.json': '{"name":"core"}',
      'tools/cli/package.json': '{"name":"cli-tool"}',
      'misc/x/package.json': '{"name":"x"}',
    }),
    [['packages/core', 'core', 'pnpm'], ['tools/cli', 'cli-tool', 'pnpm']],
  );
});

test('lerna.json packages and its default', async () => {
  deepStrictEqual(
    await detect({ 'lerna.json': '{"packages":["modules/*"]}', 'modules/m/package.json': '{"name":"m"}', 'packages/p/package.json': '{}' }),
    [['modules/m', 'm', 'lerna']],
  );
  deepStrictEqual(await detect({ 'lerna.json': '{}', 'packages/p/package.json': '{"name":"p"}' }), [['packages/p', 'p', 'lerna']]);
});

test('nx.json with project.json files, and turbo.json with workspaces', async () => {
  deepStrictEqual(
    await detect({ 'nx.json': '{}', 'apps/shop/project.json': '{"name":"shop"}', 'libs/ui/project.json': '{}' }),
    [['apps/shop', 'shop', 'nx'], ['libs/ui', 'ui', 'nx']],
  );
  deepStrictEqual(
    await detect({ 'turbo.json': '{}', 'package.json': '{"workspaces":["apps/*"]}', 'apps/docs/package.json': '{"name":"docs"}' }),
    [['apps/docs', 'docs', 'npm']],
  );
});

test('go.work use directives', async () => {
  deepStrictEqual(
    await detect({
      'go.work': 'go 1.22\nuse (\n\t./api // service\n\t./lib\n)\nuse ./cmd\n',
      'api/go.mod': 'module example.test/api\n',
      'lib/go.mod': 'module example.test/lib\n',
      'cmd/go.mod': 'module example.test/cmd\n',
    }),
    [['api', 'example.test/api', 'go'], ['cmd', 'example.test/cmd', 'go'], ['lib', 'example.test/lib', 'go']],
  );
});

test('Cargo workspace members, globs and exclude', async () => {
  deepStrictEqual(
    await detect({
      'Cargo.toml': '[workspace]\nmembers = [\n  "crates/*",\n  "tools/one",\n]\nexclude = ["crates/old"]\n',
      'crates/core/Cargo.toml': '[package]\nname = "core-lib"\n',
      'crates/old/Cargo.toml': '[package]\nname = "old"\n',
      'tools/one/Cargo.toml': '[package]\nname = "one"\n',
    }),
    [['crates/core', 'core-lib', 'cargo'], ['tools/one', 'one', 'cargo']],
  );
});

test('Maven modules, nested', async () => {
  deepStrictEqual(
    await detect({
      'pom.xml': '<project><artifactId>root</artifactId><modules><module>core</module><module>web</module></modules></project>',
      'core/pom.xml': '<project><parent><artifactId>root</artifactId></parent><artifactId>core-api</artifactId></project>',
      'web/pom.xml': '<project><artifactId>web</artifactId><modules><module>ui</module></modules></project>',
      'web/ui/pom.xml': '<project><artifactId>web-ui</artifactId></project>',
    }),
    [['core', 'core-api', 'maven'], ['web', 'web', 'maven'], ['web/ui', 'web-ui', 'maven']],
  );
});

test('Gradle includes in Groovy and Kotlin settings', async () => {
  deepStrictEqual(
    await detect({ 'settings.gradle': "rootProject.name = 'r'\ninclude ':app', ':libs:util'\n", 'app/build.gradle': '', 'libs/util/build.gradle': '' }),
    [['app', 'app', 'gradle'], ['libs/util', 'libs:util', 'gradle']],
  );
  deepStrictEqual(await detect({ 'settings.gradle.kts': 'include("svc")\n', 'svc/build.gradle.kts': '' }), [['svc', 'svc', 'gradle']]);
});

test('Python projects with several pyproject files', async () => {
  deepStrictEqual(
    await detect({
      'pyproject.toml': '[tool.uv.workspace]\nmembers = ["libs/*"]\n',
      'libs/a/pyproject.toml': '[project]\nname = "pkg-a"\n',
      'libs/b/pyproject.toml': '[tool.poetry]\nname = "pkg-b"\n',
    }),
    [['libs/a', 'pkg-a', 'python'], ['libs/b', 'pkg-b', 'python']],
  );
});

test('top-level folders are the fallback', async () => {
  deepStrictEqual(await detect({ 'README.md': '', 'src/a.ts': '', 'docs/b.md': '' }), [['docs', 'docs', 'folder'], ['src', 'src', 'folder']]);
});

test('workspace globs', () => {
  const dirs = new Set(['a', 'a/b', 'a/b/c', 'x']);
  deepStrictEqual(matchDirectories(['a/*'], dirs), ['a/b']);
  deepStrictEqual(matchDirectories(['a/**'], dirs), ['a', 'a/b', 'a/b/c']);
  deepStrictEqual(matchDirectories(['**', '!x'], dirs), ['a', 'a/b', 'a/b/c']);
});

test('pathological workspace globs match in bounded time', () => {
  const started = Date.now();
  const out = matchDirectories(['*a*a*a*a*a*a*a*a*a*a*a*a*a*b', 'a/**/**/**/x'], new Set(['a'.repeat(200), 'a/b/x']));
  deepStrictEqual(out, ['a/b/x']);
  if (Date.now() - started > 1000) throw new Error('glob matching too slow');
});
