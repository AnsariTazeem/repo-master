import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { edgeList, graphOf, spanText, symbolsOf } from './support/language-graph.ts';

const server = `use crate::util::{helper, Thing as Item};
use crate::util::missing;
use crate::absent::nothing;
use std::fmt;

pub struct Server {
    name: String,
}

pub trait Run {
    fn go(&self);
}

impl Server {
    pub fn start(&self, item: Item) {
        self.stop();
        helper();
        Self::make();
        Server::make();
        fmt::format(1);
        crate::util::other();
        missing();
        util::gone();
    }

    fn stop(&self) {}

    fn make() -> Server {
        Server { name: String::new() }
    }
}

pub fn top() {
    let server = Server::make();
}
`;

const files: Record<string, string> = {
  'src/lib.rs': 'pub mod server;\npub mod util;\n',
  'src/server.rs': server,
  'src/util.rs': 'pub fn helper() {}\n\npub struct Thing;\n\npub fn other() {}\n',
  'src/main.rs': 'use crate::server::top;\nuse crate::util;\n\nfn main() {\n    top();\n    util::helper();\n    util::nope();\n}\n',
};

test('Rust declarations are read with kinds, methods and exact spans', async () => {
  const facts = await graphOf(files);
  const symbols = symbolsOf(facts, 'src/server.rs');
  deepStrictEqual(
    symbols.map((node) => [node.id.slice('symbol:src/server.rs#'.length), node.kind]),
    [['Server', 'struct'], ['Run', 'trait'], ['Run.go', 'method'], ['Server.start', 'method'], ['Server.stop', 'method'], ['Server.make', 'method'], ['top', 'function']],
  );
  const start = symbols.find((node) => node.name === 'start')!;
  ok(spanText(start, server).startsWith('pub fn start(&self'));
  strictEqual(start.span!.startLine, 15);
  strictEqual(start.span!.startColumn, 5);
  strictEqual(start.exported, true);
  strictEqual(symbols.find((node) => node.name === 'stop')!.exported, false);
  strictEqual(start.language, 'rust');
});

test('Rust calls resolve within a file and across modules through use paths', async () => {
  const edges = edgeList(await graphOf(files));
  for (const expected of [
    'calls src/server.rs#Server.start -> src/server.rs#Server.stop',
    'calls src/server.rs#Server.start -> src/server.rs#Server.make',
    'calls src/server.rs#Server.start -> src/util.rs#helper',
    'references src/server.rs#Server.start -> src/util.rs#Thing',
    'calls src/server.rs#top -> src/server.rs#Server.make',
    'calls src/main.rs#main -> src/server.rs#top',
    'calls src/main.rs#main -> src/util.rs#helper',
    'imports src/server.rs -> src/util.rs',
    'imports src/main.rs -> src/server.rs',
    'imports src/lib.rs -> src/server.rs',
  ]) ok(edges.includes(expected), `${expected}\n${edges.join('\n')}`);
});

test('Rust references that cannot be resolved are reported and never guessed', async () => {
  const facts = await graphOf(files);
  ok(!edgeList(facts).some((edge) => edge.includes('nope') || edge.includes('gone') || edge.includes('format')));
  const gaps = facts.gaps.map((gap) => `${gap.path} ${gap.kind} ${gap.specifier} ${gap.detail}`);
  ok(gaps.some((gap) => gap.startsWith('src/server.rs unresolved-export crate::util') && gap.includes('missing')), gaps.join('\n'));
  ok(gaps.some((gap) => gap.startsWith('src/server.rs unresolved-export crate::absent') && gap.includes('nothing')), gaps.join('\n'));
  ok(gaps.some((gap) => gap.startsWith('src/server.rs external-module std')), gaps.join('\n'));
  ok(gaps.some((gap) => gap.startsWith('src/main.rs unresolved-export crate') && gap.includes('nope')), gaps.join('\n'));
});
