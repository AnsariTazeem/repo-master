import { deepStrictEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { syncAddress } from '../src/client/address-sync.ts';
import { isInvalidWorkspaceAddress, readSelection, selectionAddress } from '../src/client/selection-url.ts';
import { createWorkspaceStore } from '../src/client/store.ts';

const repo = 'Example/tools.ui';
const base = '/r/' + repo;
const pull = base + '/pull/70';

test('repository and PR reports serialize to stable, case-preserving addresses', () => {
  equal(selectionAddress({}), '/');
  deepStrictEqual(readSelection(base), { repository: repo });
  for (const report of ['overview', 'impact', 'diff'] as const) {
    const path = 'src/über %25 #1+2?&=:x.ts';
    const state = { repository: repo, merge: 70, report, path };
    const address = selectionAddress(state);
    equal(address, pull + (report === 'overview' ? '' : '/' + report) + '?' + new URLSearchParams({ file: path }));
    deepStrictEqual(readSelection(address), state);
    equal(selectionAddress(readSelection(address)), address);
  }
  equal(selectionAddress({ repository: repo, path: 'src/a.ts' }), base);
  equal(selectionAddress({ repository: repo, merge: 70 }), pull);
  equal(selectionAddress({ repository: repo, merge: Infinity }), base);
  equal(selectionAddress({ repository: 'Example/tools.ui/pull/1' }), '/');
});

test('saved root-query and index.html links retain the same PR, report and selected file', () => {
  const old = '?repository=Example%2Ftools.ui&merge=70&report=impact&path=src%2Fserver%2Fstore.ts';
  for (const prefix of ['', '/', '/index.html']) {
    const result = readSelection(prefix + old);
    equal(selectionAddress(result), pull + '/impact?file=src%2Fserver%2Fstore.ts');
  }
  equal(selectionAddress(readSelection('?repository=' + repo + '&merge=70')), pull);
  equal(selectionAddress(readSelection('?repository=' + repo + '&merge=70&report=unknown')), pull);
  equal(selectionAddress(readSelection('?repository=' + repo + '&path=a.ts')), base);
  equal(selectionAddress(readSelection(base + '/?repository=Other/project&merge=55&report=impact')), base);
  equal(selectionAddress(readSelection(pull + '/diff?file=x.ts&path=y.ts&report=impact&merge=0')), pull + '/diff?file=x.ts');
});

test('malformed identities and routes are not interpreted as another repository or PR', () => {
  for (const address of [
    '/other', '/api/health', '/assets/app.js', '//example.test/', '/r', '/r/a', '/r/a/b/else',
    '/r/../b', '/r/a/%2e%2e', '/r/a/b%2Fc', '/r/acme/app/pull/00', '/r/acme/app/pull/-2',
    '/r/acme/app/pull/9007199254740992', pull + '/extra', pull + '/impact/ignore',
    '?repository=Example%2Ftools.ui%2Fpull%2F9', '?merge=7', '?path=x.ts',
    '?repository=Example/tools.ui&repository=Other/tools.ui', '?repository=Example%2',
    '?repository=Example/tools.ui&merge=12%2Fimpact', '?repository=Example/tools.ui&merge=1&merge=2',
  ]) {
    equal(isInvalidWorkspaceAddress(address), true, address);
    deepStrictEqual(readSelection(address), {}, address);
  }
});

test('invalid or ambiguous file selectors never become a source lookup; filenames decode only once', () => {
  for (const query of [
    'file=src%2F..%2Fother.ts', 'file=%2Ftmp%2Fx.ts', 'file=src%5Cx.ts', 'file=C%3A%2Fx.ts',
    'file=src%2F%2Fx.ts', 'file=x%00.ts', 'file=x%0D.ts', 'file=x&file=y', 'file=x%F0%28%8C%28',
    'file=%GG', 'file=' + 'x'.repeat(4097),
  ]) {
    equal(selectionAddress(readSelection(pull + '/impact?' + query)), pull + '/impact', query.slice(0, 80));
  }
  equal(readSelection(pull + '/diff?file=a%252Fb').path, 'a%2Fb');
  equal(readSelection(pull + '?file=a%2Bb').path, 'a+b');
  equal(readSelection(pull + '?file=a+b').path, 'a b');
});

function navigation(initial: string) {
  const url = new URL(initial, 'https://repo.example');
  const events = new EventTarget();
  const entries = [url.href];
  const writes: string[] = [];
  let index = 0;
  const state = { retained: true };
  const nav = {
    location: url, addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    history: {
      state,
      pushState(_value: unknown, _title: string, link?: string | URL | null) {
        url.href = new URL(String(link), url).href;
        entries.splice(++index, Infinity, url.href);
        writes.push('push');
      },
      replaceState(value: unknown, _title: string, link?: string | URL | null) {
        equal(value, state);
        url.href = new URL(String(link), url).href;
        entries[index] = url.href;
        writes.push('replace');
      },
    },
  };
  return { nav, entries, writes, go(offset: number) {
    index += offset; url.href = entries[index]; events.dispatchEvent(new Event('popstate'));
  } };
}

test('old links are replaced once and back/forward reapplies tabs/files without pushing loops', () => {
  const old = '/?repository=Example/tools.ui&merge=70&report=impact&path=src%2Fa.ts#section';
  const { nav, writes, entries, go } = navigation(old);
  const store = createWorkspaceStore({ selection: readSelection(old) });
  const stop = syncAddress(store, nav);
  equal(nav.location.pathname + nav.location.search, pull + '/impact?file=src%2Fa.ts');
  equal(nav.location.hash, '#section');
  equal(entries.length, 1);
  store.getState().toggleTheme();
  store.getState().selectPath('src/a.ts');
  store.getState().openFile('src/b.ts');
  equal(nav.location.pathname + nav.location.search, pull + '/diff?file=src%2Fb.ts');
  store.getState().setReportTab('diff');
  go(-1);
  equal(store.getState().reportTab, 'impact');
  equal(store.getState().path, 'src/a.ts');
  go(1);
  equal(store.getState().reportTab, 'diff');
  equal(store.getState().path, 'src/b.ts');
  deepStrictEqual(writes, ['replace', 'push']);
  stop();
  store.getState().backToRepository();
  equal(entries.length, 2);
  deepStrictEqual(writes, ['replace', 'push']);
});

test('canonical and unknown paths are never rewritten by unrelated workspace actions', () => {
  for (const raw of [pull, pull + '/diff?file=a.ts', '/api/health', '/r/owner/repo/bad', '/other?utm=tag']) {
    const { nav, writes } = navigation(raw);
    const store = createWorkspaceStore({ selection: readSelection(raw) });
    const stop = syncAddress(store, nav);
    store.getState().toggleTheme();
    store.getState().setLeftOpen(false);
    equal(nav.location.pathname + nav.location.search, raw);
    deepStrictEqual(writes, [], raw);
    stop();
  }
});

test('adopting the repository’s known casing replaces, rather than duplicating, the same PR entry', () => {
  const raw = pull.toLowerCase() + '/impact?file=a.ts#section';
  const { nav, writes, entries } = navigation(raw);
  const initial = readSelection(raw);
  const store = createWorkspaceStore({ selection: initial });
  const stop = syncAddress(store, nav);
  store.getState().applySelection({ ...initial, repository: repo });
  equal(entries.length, 1);
  equal(nav.location.pathname + nav.location.search + nav.location.hash, pull + '/impact?file=a.ts#section');
  deepStrictEqual(writes, ['replace']);
  stop();
});
