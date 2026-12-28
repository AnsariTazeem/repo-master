import { posix } from 'node:path';
import type { Node } from 'web-tree-sitter';
import type { LanguageAdapter, RevisionContext } from './adapter.ts';
import { Collector, walk } from './collector.ts';
import { field, named, same, withTree } from './runtime.ts';

const typeKinds = {
  class_declaration: 'class',
  interface_declaration: 'interface',
  enum_declaration: 'enum',
  record_declaration: 'class',
  annotation_type_declaration: 'interface',
} as const;

/** `a.b.c` for a chain of field reads on a plain name, otherwise undefined. */
function chain(node: Node | null): string | undefined {
  if (!node) return undefined;
  if (node.type === 'identifier' || node.type === 'type_identifier') return node.text;
  if (node.type !== 'field_access') return undefined;
  const head = chain(field(node, 'object'));
  const tail = field(node, 'field');
  return head && tail ? `${head}.${tail.text}` : undefined;
}

const isPrivate = (node: Node) => named(node).some((child) => child.type === 'modifiers' && /\bprivate\b/.test(child.text));

function readFile(_path: string, text: string) {
  return withTree('java', text, (root) => {
    const found = new Collector(text);
    found.unit = '';

    const scan = (start: Node) =>
      walk(start, (node) => {
        switch (node.type) {
          case 'method_invocation': {
            const name = field(node, 'name');
            const target = field(node, 'object');
            if (!name) return true;
            if (!target) found.reference('call', name.text, name, { enclosing: true });
            else if (target.type === 'this') found.reference('call', name.text, name, { receiver: true });
            else {
              const qualifier = chain(target);
              if (qualifier) found.reference('call', name.text, name, { qualifier });
            }
            return true;
          }
          case 'object_creation_expression': {
            const type = field(node, 'type');
            const name = type?.type === 'generic_type' ? named(type)[0] : type;
            if (name?.type === 'type_identifier') found.reference('call', name.text, name);
            return true;
          }
          case 'type_identifier': {
            const parent = node.parent;
            const created = parent?.type === 'object_creation_expression' || (parent?.type === 'generic_type' && parent.parent?.type === 'object_creation_expression');
            if (!created) found.reference('type', node.text, node);
            return true;
          }
          case 'scoped_type_identifier': {
            const parts = named(node);
            const last = parts[parts.length - 1];
            const qualifier = parts.slice(0, -1).map((part) => part.text).join('.');
            if (last && qualifier) found.reference('type', last.text, last, { qualifier });
            return false;
          }
          case 'class_declaration':
          case 'interface_declaration':
          case 'enum_declaration':
          case 'record_declaration':
          case 'annotation_type_declaration':
            return node === start;
          default:
            return true;
        }
      });

    const readType = (node: Node) => {
      const name = field(node, 'name');
      if (!name) return;
      const kind = typeKinds[node.type as keyof typeof typeKinds];
      found.declare(name.text, kind, node, { exported: !isPrivate(node) }, () => {
        for (const child of named(node)) {
          if (same(child, field(node, 'name')) || same(child, field(node, 'body'))) continue;
          scan(child);
        }
        const body = field(node, 'body');
        for (const member of body ? named(body) : []) readMember(member, name.text);
      });
    };

    const readMember = (node: Node, container: string) => {
      if (node.type in typeKinds) readType(node);
      else if (node.type === 'method_declaration' || node.type === 'constructor_declaration' || node.type === 'compact_constructor_declaration') {
        const name = field(node, 'name');
        if (!name) return;
        found.declare(name.text, 'method', node, { container, exported: !isPrivate(node) }, () => {
          for (const child of named(node)) if (!same(child, name)) scan(child);
        });
      } else scan(node);
    };

    for (const node of named(root)) {
      if (node.type === 'package_declaration') found.unit = named(node)[0]?.text ?? '';
      else if (node.type === 'import_declaration') {
        const target = named(node).find((child) => child.type === 'scoped_identifier' || child.type === 'identifier');
        if (!target) continue;
        const wildcard = named(node).some((child) => child.type === 'asterisk');
        const isStatic = node.children.some((child) => child?.type === 'static');
        const parts = target.text.split('.');
        const span = found.spanOf(node);
        if (isStatic) {
          const owner = wildcard ? parts : parts.slice(0, -1);
          const type = owner[owner.length - 1];
          found.imports.push({ specifier: owner.slice(0, -1).join('.'), names: [{ name: type, local: type }], span });
        } else if (wildcard) found.imports.push({ specifier: target.text, names: [], wildcard: true, span });
        else found.imports.push({ specifier: parts.slice(0, -1).join('.'), names: [{ name: parts[parts.length - 1], local: parts[parts.length - 1] }], span });
      } else if (node.type in typeKinds) readType(node);
    }
    return found.result();
  });
}

/** A Java package is the set of files declared in the directories that end with its path. */
function locateInRevision(specifier: string, context: RevisionContext) {
  const suffix = specifier.split('.').join('/');
  const matches = [...context.revisionPaths].filter((path) => {
    if (!path.endsWith('.java')) return false;
    const directory = posix.dirname(path);
    return directory === suffix || directory.endsWith(`/${suffix}`);
  });
  if (!matches.length) return { state: 'external' } as const;
  const indexed = matches.filter((path) => context.scope.has(path)).sort();
  return indexed.length ? ({ state: 'resolved', paths: indexed, package: true } as const) : ({ state: 'out-of-scope' } as const);
}

export const javaAdapter: LanguageAdapter = { name: 'Java', id: 'java', extensions: ['.java'], grammar: 'java', parse: readFile, locateInRevision };
