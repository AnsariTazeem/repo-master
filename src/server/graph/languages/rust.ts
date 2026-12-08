import { posix } from 'node:path';
import type { Node } from 'web-tree-sitter';
import type { ImportLocation, LanguageAdapter, RevisionContext } from './adapter.ts';
import { Collector, walk } from './collector.ts';
import { field, named, same, withTree } from './runtime.ts';

const hasVisibility = (node: Node) => named(node).some((child) => child.type === 'visibility_modifier');

/** Type name behind an impl target such as `Server` or `Server<T>`. */
function implTarget(node: Node | null): string | undefined {
  if (!node) return undefined;
  if (node.type === 'type_identifier') return node.text;
  if (node.type === 'generic_type') return implTarget(field(node, 'type'));
  return undefined;
}

const dotted = (text: string) => text.replace(/\s+/g, '').split('::').join('.');

interface UseLeaf {
  segments: string[];
  alias?: string;
  wildcard: boolean;
}

/** Flattens a use tree such as `a::{b, c as d, e::*}` into one leaf per imported path. */
function useLeaves(node: Node | null, prefix: string[] = []): UseLeaf[] {
  if (!node) return [];
  const path = (item: Node | null) => (item ? item.text.replace(/\s+/g, '').split('::') : []);
  switch (node.type) {
    case 'scoped_use_list':
      return named(field(node, 'list') ?? node).flatMap((item) => useLeaves(item, [...prefix, ...path(field(node, 'path'))]));
    case 'use_list':
      return named(node).flatMap((item) => useLeaves(item, prefix));
    case 'use_as_clause':
      return [{ segments: [...prefix, ...path(field(node, 'path'))], alias: field(node, 'alias')?.text, wildcard: false }];
    case 'use_wildcard':
      return [{ segments: [...prefix, ...path(named(node)[0] ?? null)], wildcard: true }];
    case 'self':
      return [{ segments: prefix, wildcard: false }];
    default:
      return [{ segments: [...prefix, ...path(node)], wildcard: false }];
  }
}

function readFile(path: string, text: string) {
  return withTree('rust', text, (root) => {
    const found = new Collector(text);
    found.unit = path;

    const scan = (start: Node) =>
      walk(start, (node) => {
        switch (node.type) {
          case 'call_expression': {
            const callee = field(node, 'function');
            if (callee?.type === 'identifier') found.reference('call', callee.text, callee);
            else if (callee?.type === 'scoped_identifier') {
              const qualifier = field(callee, 'path');
              const name = field(callee, 'name');
              if (qualifier && name) {
                found.reference('call', name.text, name, qualifier.text === 'Self' ? { receiver: true } : { qualifier: dotted(qualifier.text) });
              }
            } else if (callee?.type === 'field_expression') {
              const target = field(callee, 'value');
              const name = field(callee, 'field');
              if (target?.type === 'self' && name) found.reference('call', name.text, name, { receiver: true });
            }
            return true;
          }
          case 'type_identifier': {
            const parent = node.parent;
            const declares = parent && field(parent, 'name')?.id === node.id;
            if (!declares) found.reference('type', node.text, node);
            return true;
          }
          case 'scoped_type_identifier': {
            const qualifier = field(node, 'path');
            const name = field(node, 'name');
            if (qualifier && name) found.reference('type', name.text, name, { qualifier: dotted(qualifier.text) });
            return false;
          }
          case 'use_declaration':
          case 'mod_item':
            return false;
          default:
            return true;
        }
      });

    const readItems = (parent: Node, container?: string) => {
      for (const node of named(parent)) readItem(node, container);
    };

    const readItem = (node: Node, container?: string) => {
      const name = field(node, 'name');
      switch (node.type) {
        case 'use_declaration':
          for (const leaf of useLeaves(field(node, 'argument'))) {
            if (leaf.segments.length < 2 && !leaf.wildcard) continue;
            const span = found.spanOf(node);
            if (leaf.wildcard) found.imports.push({ specifier: leaf.segments.join('::'), names: [], wildcard: true, span });
            else {
              const module = leaf.segments.slice(0, -1).join('::');
              const last = leaf.segments[leaf.segments.length - 1];
              found.imports.push({ specifier: module, names: [{ name: last, local: leaf.alias ?? last }], span });
            }
          }
          return;
        case 'mod_item': {
          if (!name) return;
          const body = field(node, 'body');
          if (!body) found.imports.push({ specifier: `self::${name.text}`, alias: name.text, names: [], span: found.spanOf(node) });
          else found.declare(name.text, 'module', node, { exported: hasVisibility(node) }, () => readItems(body));
          return;
        }
        case 'function_item':
        case 'function_signature_item':
          if (name) {
            found.declare(name.text, container ? 'method' : 'function', node, { container, exported: hasVisibility(node) }, () => {
              for (const child of named(node)) if (!same(child, name)) scan(child);
            });
          }
          return;
        case 'struct_item':
        case 'union_item':
        case 'enum_item':
        case 'type_item':
        case 'trait_item': {
          if (!name) return;
          const kind = node.type === 'enum_item' ? 'enum' : node.type === 'trait_item' ? 'trait' : node.type === 'type_item' ? 'type' : 'struct';
          found.declare(name.text, kind, node, { exported: hasVisibility(node) }, () => {
            for (const child of named(node)) {
              if (same(child, name)) continue;
              if (node.type === 'trait_item' && same(child, field(node, 'body'))) readItems(child, name.text);
              else scan(child);
            }
          });
          return;
        }
        case 'impl_item': {
          const target = implTarget(field(node, 'type'));
          const body = field(node, 'body');
          for (const child of named(node)) if (!same(child, body)) scan(child);
          if (body && target) readItems(body, target);
          return;
        }
        default:
          scan(node);
      }
    };

    readItems(root);
    return found.result();
  });
}

const moduleDir = (path: string) => {
  const base = posix.basename(path);
  return ['mod.rs', 'lib.rs', 'main.rs'].includes(base) ? posix.dirname(path) : posix.join(posix.dirname(path), base.slice(0, -3));
};

const crateRoot = (path: string) => {
  const parts = path.split('/');
  const index = parts.lastIndexOf('src');
  return index >= 0 ? parts.slice(0, index + 1).join('/') : '';
};

/** Walks a module path through files named after each module. */
function locate(from: string, specifier: string, context: RevisionContext): ImportLocation {
  const exists = (path: string) => context.revisionPaths.has(path);
  const [first, ...rest] = specifier.split('::');
  const child = (directory: string, name: string) => [posix.join(directory, `${name}.rs`), posix.join(directory, name, 'mod.rs')].find(exists);
  const moduleFile = (directory: string) =>
    [posix.join(directory, 'mod.rs'), `${directory}.rs`, posix.join(directory, 'lib.rs'), posix.join(directory, 'main.rs')].find(exists);

  let directory: string;
  let file: string | undefined;
  let remaining = rest;
  if (first === 'crate') {
    directory = crateRoot(from) || '.';
    file = moduleFile(directory) ?? undefined;
  } else if (first === 'self') {
    directory = moduleDir(from);
    file = from;
  } else if (first === 'super') {
    directory = posix.dirname(moduleDir(from));
    file = moduleFile(directory);
    while (remaining[0] === 'super') {
      directory = posix.dirname(directory);
      file = moduleFile(directory);
      remaining = remaining.slice(1);
    }
  } else if (child(moduleDir(from), first)) {
    directory = moduleDir(from);
    remaining = [first, ...rest];
    file = from;
  } else return { state: 'external' };
  if (!file) return { state: 'unresolved' };
  for (const segment of remaining) {
    const next = child(directory, segment);
    if (!next) break;
    file = next;
    directory = moduleDir(next);
  }
  if (directory === '.' && !file) return { state: 'unresolved' };
  return context.scope.has(file) ? { state: 'resolved', paths: [file], package: false } : { state: 'out-of-scope' };
}

export const rustAdapter: LanguageAdapter = {
  name: 'Rust',
  id: 'rust',
  extensions: ['.rs'],
  grammar: 'rust',
  parse: readFile,
  locate,
  member: (specifier, name) => (specifier ? `${specifier}::${name}` : name),
};
