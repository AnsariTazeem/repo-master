import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { edgeList, graphOf, spanText, symbolsOf } from './support/language-graph.ts';

const service = `package com.acme.app;

import com.acme.util.Helper;
import com.acme.util.Gone;
import com.acme.model.*;
import java.util.List;

public class Service implements Runner {
  private final Item item = new Item();

  public void run(Helper helper) {
    prepare();
    this.prepare();
    Helper.format("x");
    Helper.absent();
    Gone.call();
    Audit.log();
  }

  private void prepare() {}

  interface Runner {
    void run(Helper helper);
  }

  enum Mode { FAST, SLOW }
}
`;

const files: Record<string, string> = {
  'src/main/java/com/acme/app/Service.java': service,
  'src/main/java/com/acme/app/Audit.java': 'package com.acme.app;\n\nclass Audit {\n  static void log() {}\n}\n',
  'src/main/java/com/acme/util/Helper.java': 'package com.acme.util;\n\npublic class Helper {\n  public static String format(String v) {\n    return v;\n  }\n}\n',
  'src/main/java/com/acme/model/Item.java': 'package com.acme.model;\n\npublic class Item {}\n',
};
const at = 'src/main/java/com/acme/app/Service.java';

test('Java declarations are read with kinds, methods and exact spans', async () => {
  const facts = await graphOf(files);
  const symbols = symbolsOf(facts, at);
  deepStrictEqual(
    symbols.map((node) => [node.id.slice(`symbol:${at}#`.length), node.kind]),
    [['Service', 'class'], ['Service.run', 'method'], ['Service.prepare', 'method'], ['Runner', 'interface'], ['Runner.run', 'method'], ['Mode', 'enum']],
  );
  const run = symbols.find((node) => node.name === 'run')!;
  ok(spanText(run, service).startsWith('public void run(Helper helper)'));
  strictEqual(run.span!.startLine, 11);
  strictEqual(run.span!.startColumn, 3);
  strictEqual(symbols.find((node) => node.name === 'prepare')!.exported, false);
  strictEqual(run.language, 'java');
});

test('Java calls resolve within a class, a package and through imports', async () => {
  const edges = edgeList(await graphOf(files));
  for (const expected of [
    `calls ${at}#Service.run -> ${at}#Service.prepare`,
    `calls ${at}#Service.run -> src/main/java/com/acme/util/Helper.java#Helper.format`,
    `calls ${at}#Service.run -> src/main/java/com/acme/app/Audit.java#Audit.log`,
    `calls ${at}#Service -> src/main/java/com/acme/model/Item.java#Item`,
    `references ${at}#Service.run -> src/main/java/com/acme/util/Helper.java#Helper`,
    `imports ${at} -> src/main/java/com/acme/util/Helper.java`,
    `imports ${at} -> src/main/java/com/acme/model/Item.java`,
  ]) ok(edges.includes(expected), `${expected}\n${edges.join('\n')}`);
  ok(!edges.includes(`calls ${at}#Service -> src/main/java/com/acme/app/Audit.java#Audit.log`), 'calls inside a method belong to the method, not its class');
});

test('Java references that cannot be resolved are reported and never guessed', async () => {
  const facts = await graphOf(files);
  const edges = edgeList(facts);
  ok(!edges.some((edge) => edge.includes('absent') || edge.includes('Gone')));
  const gaps = facts.gaps.filter((gap) => gap.path === at).map((gap) => `${gap.kind} ${gap.specifier} ${gap.detail}`);
  ok(gaps.some((gap) => gap.startsWith('unresolved-export com.acme.util') && gap.includes('Gone')), gaps.join('\n'));
  ok(gaps.some((gap) => gap.startsWith('external-module java.util')), gaps.join('\n'));
});
