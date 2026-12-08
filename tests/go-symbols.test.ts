import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { edgeList, graphOf, spanText, symbolsOf } from './support/language-graph.ts';

const server = `package server

import (
	"fmt"
	u "example.com/app/internal/util"
)

// Naïve é comment
type Server struct{ name string }

type Runner interface {
	Run() error
}

type Mode string

func (s *Server) Start(mode Mode) error {
	fmt.Println(s.name)
	s.stop()
	u.Format(s.name)
	return helper()
}

func (s *Server) stop() {}

func helper() error { return nil }
`;

const files: Record<string, string> = {
  'server/server.go': server,
  'server/extra.go': `package server

func Extra(s *Server) { helper() }
`,
  'internal/util/util.go': `package util

func Format(v string) string { return v }
`,
  'cmd/main.go': `package main

import (
	"example.com/app/internal/util"
	"example.com/app/internal/missing"
	"example.com/app/server"
)

func main() {
	util.Format("x")
	util.Absent()
	missing.Do()
	var s server.Server
	_ = s
}
`,
};

test('Go declarations are read with kinds, methods and exact spans', async () => {
  const facts = await graphOf(files);
  const symbols = symbolsOf(facts, 'server/server.go');
  deepStrictEqual(
    symbols.map((node) => [node.id.slice('symbol:server/server.go#'.length), node.kind]),
    [['Server', 'struct'], ['Runner', 'interface'], ['Mode', 'type'], ['Server.Start', 'method'], ['Server.stop', 'method'], ['helper', 'function']],
  );
  const start = symbols.find((node) => node.name === 'Start')!;
  ok(spanText(start, server).startsWith('func (s *Server) Start'));
  ok(spanText(start, server).endsWith('}'));
  strictEqual(start.span!.startLine, 17);
  strictEqual(start.span!.startColumn, 1);
  strictEqual(start.exported, true);
  strictEqual(symbols.find((node) => node.name === 'helper')!.exported, false);
  strictEqual(start.language, 'go');
});

test('Go calls resolve inside a package, across files of the package and through import paths', async () => {
  const edges = edgeList(await graphOf(files));
  ok(edges.includes('calls server/server.go#Server.Start -> server/server.go#helper'));
  ok(edges.includes('calls server/server.go#Server.Start -> server/server.go#Server.stop'));
  ok(edges.includes('references server/server.go#Server.Start -> server/server.go#Mode'));
  ok(edges.includes('calls server/extra.go#Extra -> server/server.go#helper'));
  ok(edges.includes('calls server/server.go#Server.Start -> internal/util/util.go#Format'));
  ok(edges.includes('calls cmd/main.go#main -> internal/util/util.go#Format'));
  ok(edges.includes('references cmd/main.go#main -> server/server.go#Server'));
  ok(edges.includes('imports cmd/main.go -> internal/util/util.go'));
  ok(!edges.includes('imports cmd/main.go -> internal/missing/missing.go'));
});

test('Go references that cannot be resolved are reported as gaps and never guessed', async () => {
  const facts = await graphOf(files);
  const edges = edgeList(facts);
  ok(!edges.some((edge) => edge.includes('Absent')));
  const gaps = facts.gaps.filter((gap) => gap.path === 'cmd/main.go').map((gap) => [gap.kind, gap.specifier, gap.detail]);
  ok(gaps.some((gap) => gap[0] === 'unresolved-export' && String(gap[2]).includes('Absent')), JSON.stringify(gaps));
  ok(facts.gaps.some((gap) => gap.path === 'server/server.go' && gap.kind === 'external-module' && gap.specifier === 'fmt'));
});

test('Go test files are not treated as the package of an import', async () => {
  const facts = await graphOf({
    ...files,
    'internal/util/util_test.go': 'package util\n\nfunc Format(v string) string { return "t" }\n',
  });
  ok(edgeList(facts).includes('calls cmd/main.go#main -> internal/util/util.go#Format'));
});
