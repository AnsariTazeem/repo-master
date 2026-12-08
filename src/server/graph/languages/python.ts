import { posix } from 'node:path';
import type { Node } from 'web-tree-sitter';
import type { ImportLocation, LanguageAdapter, RevisionContext } from './adapter.ts';
import { Collector, walk } from './collector.ts';
import { field, named, same, withTree } from './runtime.ts';

/** `a.b.c` for a chain of attribute reads on a plain name, otherwise undefined. */
function chain(node: Node | null): string | undefined {
  if (!node) return undefined;
  if (node.type === 'identifier') return node.text;
  if (node.type !== 'attribute') return undefined;
  const head = chain(field(node, 'object'));
  const tail = field(node, 'attribute');
  return head && tail ? `${head}.${tail.text}` : undefined;
}

const dottedName = (node: Node | null) => node?.text.replace(/\s+/g, '') ?? '';

function readFile(path: string, text: string) {
  return withTree('python', text, (root) => {
    const found = new Collector(text);
    found.unit = path;

    const readImport = (node: Node) => {
      if (node.type === 'import_statement') {
        for (const target of named(node)) {
          const aliased = target.type === 'aliased_import';
          const module = dottedName(aliased ? field(target, 'name') : target);
          const alias = aliased ? field(target, 'alias')?.text : module;
          if (module) found.imports.push({ specifier: module, alias, names: [], span: found.spanOf(node) });
        }
        return;
      }
      const module = dottedName(field(node, 'module_name'));
      const names: Array<{ name: string; local: string }> = [];
      let wildcard = false;
      for (const child of named(node)) {
        if (child.type === 'wildcard_import') wildcard = true;
        else if (same(child, field(node, 'module_name'))) continue;
        else if (child.type === 'dotted_name') names.push({ name: child.text, local: child.text });
        else if (child.type === 'aliased_import') {
          const name = dottedName(field(child, 'name'));
          names.push({ name, local: field(child, 'alias')?.text ?? name });
        }
      }
      if (module) found.imports.push({ specifier: module, names, wildcard, span: found.spanOf(node) });
    };

    const scan = (start: Node) =>
      walk(start, (node) => {
        switch (node.type) {
          case 'call': {
            const callee = field(node, 'function');
            if (callee?.type === 'identifier') found.reference('call', callee.text, callee);
            else if (callee?.type === 'attribute') {
              const qualifier = chain(field(callee, 'object'));
              const name = field(callee, 'attribute');
              if (qualifier && name) {
                found.reference('call', name.text, name, qualifier === 'self' || qualifier === 'cls' ? { receiver: true } : { qualifier });
              }
            }
            return true;
          }
          case 'decorator': {
            const target = named(node)[0];
            if (target?.type === 'identifier') found.reference('call', target.text, target);
            else if (target?.type === 'attribute') {
              const qualifier = chain(field(target, 'object'));
              const name = field(target, 'attribute');
              if (qualifier && name) found.reference('call', name.text, name, { qualifier });
            }
            return true;
          }
          case 'type': {
            walk(node, (inner) => {
              if (inner.type === 'identifier') found.reference('type', inner.text, inner);
              else if (inner.type === 'attribute') {
                const qualifier = chain(field(inner, 'object'));
                const name = field(inner, 'attribute');
                if (qualifier && name) found.reference('type', name.text, name, { qualifier });
                return false;
              }
            });
            return false;
          }
          default:
            return true;
        }
      });

    const declare = (node: Node, container?: string) => {
      const name = field(node, 'name');
      if (!name) return;
      if (node.type === 'class_definition') {
        found.declare(name.text, 'class', node, { exported: true }, () => {
          const superclasses = field(node, 'superclasses');
          for (const base of superclasses ? named(superclasses) : []) {
            if (base.type === 'identifier') found.reference('type', base.text, base);
          }
          for (const child of named(field(node, 'body') ?? node)) visitStatement(child, name.text);
        });
      } else {
        found.declare(name.text, container ? 'method' : 'function', node, { container, exported: true }, () => {
          for (const child of named(node)) if (!same(child, field(node, 'name'))) scan(child);
        });
      }
    };

    const visitStatement = (node: Node, container?: string) => {
      if (node.type === 'decorated_definition') {
        const definition = field(node, 'definition');
        for (const decorator of named(node).filter((child) => child.type === 'decorator')) scan(decorator);
        if (definition) visitStatement(definition, container);
      } else if (node.type === 'function_definition' || node.type === 'class_definition') declare(node, container);
      else if (node.type === 'import_statement' || node.type === 'import_from_statement') {
        if (!container) readImport(node);
      } else scan(node);
    };

    for (const node of named(root)) visitStatement(node);
    return found.result();
  });
}

function locate(from: string, specifier: string, context: RevisionContext): ImportLocation {
  const dots = /^\.*/.exec(specifier)![0].length;
  const rest = specifier.slice(dots).split('.').filter(Boolean).join('/');
  const probe = (base: string) => {
    const stem = posix.join(base, rest);
    return [rest ? `${stem}.py` : undefined, posix.join(stem, '__init__.py')].find((candidate) => candidate && context.revisionPaths.has(candidate));
  };
  let found: string | undefined;
  if (dots > 0) {
    let base = posix.dirname(from);
    for (let level = 1; level < dots; level += 1) base = posix.dirname(base);
    found = probe(base);
    if (!found) return { state: 'unresolved' };
  } else {
    for (let base = posix.dirname(from); ; base = posix.dirname(base)) {
      found = probe(base === '.' ? '' : base);
      if (found || base === '.' || base === '/') break;
    }
    if (!found) return { state: 'external' };
  }
  return context.scope.has(found) ? { state: 'resolved', paths: [found], package: false } : { state: 'out-of-scope' };
}

export const pythonAdapter: LanguageAdapter = {
  name: 'Python',
  id: 'python',
  extensions: ['.py'],
  grammar: 'python',
  parse: readFile,
  locate,
  member: (specifier, name) => (specifier.endsWith('.') ? specifier + name : `${specifier}.${name}`),
};
