import { posix } from 'node:path';
import type { Node } from 'web-tree-sitter';
import type { LanguageAdapter, RevisionContext } from './adapter.ts';
import { Collector, walk } from './collector.ts';
import { field, named, withTree } from './runtime.ts';

const typeName = (node: Node | null): string | undefined => {
  if (!node) return undefined;
  if (node.type === 'type_identifier') return node.text;
  if (node.type === 'pointer_type' || node.type === 'generic_type' || node.type === 'parenthesized_type') {
    return typeName(field(node, 'type') ?? named(node)[0] ?? null);
  }
  return undefined;
};

const isExported = (name: string) => /^\p{Lu}/u.test(name);

/** Chain of plain identifiers such as `a.b`, or undefined when the operand is any other expression. */
const operandPath = (node: Node | null): string | undefined => {
  if (!node) return undefined;
  if (node.type === 'identifier' || node.type === 'package_identifier') return node.text;
  if (node.type !== 'selector_expression') return undefined;
  const head = operandPath(field(node, 'operand'));
  const tail = field(node, 'field');
  return head && tail ? `${head}.${tail.text}` : undefined;
};

const defaultAlias = (specifier: string) => {
  const parts = specifier.split('/');
  const last = parts[parts.length - 1];
  return /^v\d+$/.test(last) && parts.length > 1 ? parts[parts.length - 2] : last;
};

function readFile(path: string, text: string) {
  return withTree('go', text, (root) => {
    const found = new Collector(text);
    let packageName = '';
    for (const child of named(root)) {
      if (child.type === 'package_clause') packageName = named(child)[0]?.text ?? '';
    }
    found.unit = `${posix.dirname(path)}:${packageName}`;

    const readType = (node: Node) => {
      const name = field(node, 'name');
      if (!name) return;
      const body = field(node, 'type');
      const kind = body?.type === 'struct_type' ? 'struct' : body?.type === 'interface_type' ? 'interface' : 'type';
      found.declare(name.text, kind, node, { exported: isExported(name.text) }, () => scan(node));
    };

    let receiverName: string | undefined;
    const scanNode = (start: Node) => {
        walk(start, (node) => {
          switch (node.type) {
            case 'call_expression': {
              const callee = field(node, 'function');
              if (callee?.type === 'identifier') found.reference('call', callee.text, callee);
              else if (callee?.type === 'selector_expression') {
                const qualifier = operandPath(field(callee, 'operand'));
                const name = field(callee, 'field');
                if (qualifier && name) {
                  found.reference('call', name.text, name, qualifier === receiverName ? { receiver: true } : { qualifier });
                }
              }
              return true;
            }
            case 'qualified_type': {
              const pkg = field(node, 'package');
              const name = field(node, 'name');
              if (pkg && name) found.reference('type', name.text, name, { qualifier: pkg.text });
              return false;
            }
            case 'type_identifier': {
              const parent = node.parent;
              const declaresName = parent && (parent.type === 'type_spec' || parent.type === 'type_alias') && field(parent, 'name')?.id === node.id;
              if (!declaresName) found.reference('type', node.text, node);
              return true;
            }
            default:
              return true;
          }
        });
    };
    const scan = (from: Node) => named(from).forEach(scanNode);

    for (const node of named(root)) {
      if (node.type === 'import_declaration') {
        walk(node, (spec) => {
          if (spec.type !== 'import_spec') return true;
          const path = field(spec, 'path');
          if (!path) return false;
          const specifier = path.text.slice(1, -1);
          const label = field(spec, 'name')?.text;
          found.imports.push({
            specifier,
            alias: label === '_' || label === '.' ? undefined : (label ?? defaultAlias(specifier)),
            names: [],
            wildcard: label === '.',
            span: found.spanOf(spec),
          });
          return false;
        });
      } else if (node.type === 'function_declaration') {
        const name = field(node, 'name');
        if (name) found.declare(name.text, 'function', node, { exported: isExported(name.text) }, () => scan(node));
      } else if (node.type === 'method_declaration') {
        const name = field(node, 'name');
        const receiver = field(node, 'receiver');
        const declaration = receiver ? named(receiver)[0] : undefined;
        const container = typeName(declaration ? field(declaration, 'type') : null);
        receiverName = declaration ? field(declaration, 'name')?.text : undefined;
        if (name) found.declare(name.text, 'method', node, { container, exported: isExported(name.text) }, () => scan(node));
        receiverName = undefined;
      } else if (node.type === 'type_declaration') {
        for (const spec of named(node)) if (spec.type === 'type_spec' || spec.type === 'type_alias') readType(spec);
      } else scanNode(node);
    }
    return found.result();
  });
}

/** Go packages are directories, so an import path is matched to the longest directory it ends with. */
function locateInRevision(specifier: string, context: RevisionContext) {
  const dotted = specifier.split('/')[0].includes('.');
  if (!dotted) return { state: 'external' } as const;
  const directories = new Map<string, string[]>();
  for (const path of context.revisionPaths) {
    if (!path.endsWith('.go')) continue;
    const directory = posix.dirname(path);
    directories.set(directory, [...(directories.get(directory) ?? []), path]);
  }
  const parts = specifier.split('/');
  for (let start = 1; start < parts.length; start += 1) {
    const candidate = parts.slice(start).join('/');
    const files = directories.get(candidate)?.filter((path) => !path.endsWith('_test.go'));
    if (!files?.length) continue;
    const indexed = files.filter((path) => context.scope.has(path)).sort();
    return indexed.length ? ({ state: 'resolved', paths: indexed, package: true } as const) : ({ state: 'out-of-scope' } as const);
  }
  return { state: 'external' } as const;
}

export const goAdapter: LanguageAdapter = { name: 'Go', id: 'go', extensions: ['.go'], grammar: 'go', parse: readFile, locateInRevision };
