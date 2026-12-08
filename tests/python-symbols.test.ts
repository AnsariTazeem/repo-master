import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { edgeList, graphOf, spanText, symbolsOf } from './support/language-graph.ts';

const service = `from .util import helper as assist, shared
from . import models
import app.util
import json
from .absent import nothing
from .util import missing_name

class Service(Base):
    def run(self, item: models.Item):
        self.prepare()
        assist(item)
        models.build()
        app.util.shared()
        json.dumps(item)
        models.gone()

    def prepare(self):
        return Service.create()

    @staticmethod
    def create():
        return top()


@decorate
def top():
    return Service()
`;

const files: Record<string, string> = {
  'app/service.py': service,
  'app/util.py': 'def helper(x):\n    return x\n\n\ndef shared():\n    return 1\n',
  'app/models.py': 'class Item:\n    pass\n\n\ndef build():\n    return Item()\n',
  'app/__init__.py': '',
  'app/main.py': 'from app.service import Service, top\nfrom app import util\n\n\ndef main():\n    util.helper(1)\n    top()\n    Service().run(None)\n',
};

test('Python declarations are read with kinds, methods and exact spans', async () => {
  const facts = await graphOf(files);
  const symbols = symbolsOf(facts, 'app/service.py');
  deepStrictEqual(
    symbols.map((node) => [node.id.slice('symbol:app/service.py#'.length), node.kind]),
    [['Service', 'class'], ['Service.run', 'method'], ['Service.prepare', 'method'], ['Service.create', 'method'], ['top', 'function']],
  );
  const run = symbols.find((node) => node.name === 'run')!;
  ok(spanText(run, service).startsWith('def run(self'));
  strictEqual(run.span!.startLine, 9);
  strictEqual(run.span!.startColumn, 5);
  strictEqual(run.language, 'python');
  const klass = symbols[0];
  ok(spanText(klass, service).startsWith('class Service') && spanText(klass, service).includes('def create'));
});

test('Python calls resolve within a module and across files through imports', async () => {
  const edges = edgeList(await graphOf(files));
  for (const expected of [
    'calls app/service.py#Service.run -> app/service.py#Service.prepare',
    'calls app/service.py#Service.prepare -> app/service.py#Service.create',
    'calls app/service.py#Service.create -> app/service.py#top',
    'calls app/service.py#top -> app/service.py#Service',
    'calls app/service.py#Service.run -> app/util.py#helper',
    'calls app/service.py#Service.run -> app/util.py#shared',
    'calls app/service.py#Service.run -> app/models.py#build',
    'references app/service.py#Service.run -> app/models.py#Item',
    'calls app/main.py#main -> app/service.py#top',
    'calls app/main.py#main -> app/util.py#helper',
    'imports app/service.py -> app/util.py',
    'imports app/main.py -> app/service.py',
  ]) ok(edges.includes(expected), `${expected}\n${edges.join('\n')}`);
});

test('Python references that cannot be resolved are reported and never guessed', async () => {
  const facts = await graphOf(files);
  const gaps = facts.gaps.filter((gap) => gap.path === 'app/service.py').map((gap) => `${gap.kind} ${gap.specifier} ${gap.detail}`);
  ok(gaps.some((gap) => gap.startsWith('unresolved-module .absent')), gaps.join('\n'));
  ok(gaps.some((gap) => gap.startsWith('unresolved-export .util') && gap.includes('missing_name')), gaps.join('\n'));
  ok(gaps.some((gap) => gap.startsWith('unresolved-export .models') && gap.includes('gone')), gaps.join('\n'));
  ok(gaps.some((gap) => gap.startsWith('external-module json')), gaps.join('\n'));
  ok(!edgeList(facts).some((edge) => edge.includes('gone') || edge.includes('dumps')));
});
