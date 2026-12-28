import type { AdapterFile, AdapterImport, AdapterReference, ImportLocation, LanguageAdapter, RevisionContext } from './languages/adapter.ts';
import { createFileNode, fileNodeId } from './parse-file.ts';
import type { CoverageGap, EdgeBasis, EdgeKind, GraphNode, SourceSpan } from './types.ts';

export interface AdapterSource {
  path: string;
  adapter: LanguageAdapter;
  parsed: AdapterFile;
  fileNode: GraphNode;
  /** Symbol nodes in the order of `parsed.symbols`. */
  nodes: GraphNode[];
}

export interface LinkSinks {
  addEdge(kind: EdgeKind, source: string, target: string, path: string, span: SourceSpan, basis?: EdgeBasis): void;
  addGap(gap: CoverageGap): void;
}

const typeKinds = new Set(['class', 'struct', 'interface', 'trait', 'enum', 'type']);

export function parseAdapterFile(path: string, text: string, adapter: LanguageAdapter): AdapterSource {
  const parsed = adapter.parse(path, text);
  const used = new Set<string>();
  const nodes = parsed.symbols.map((symbol): GraphNode => {
    const label = symbol.container ? `${symbol.container}.${symbol.name}` : symbol.name;
    let id = `symbol:${path}#${label}`;
    for (let copy = 2; used.has(id); copy += 1) id = `symbol:${path}#${label}~${copy}`;
    used.add(id);
    return {
      id,
      kind: symbol.kind,
      name: symbol.name,
      path,
      language: adapter.id,
      exported: symbol.exported,
      exportNames: symbol.exported ? [label] : [],
      span: symbol.span,
    };
  });
  return { path, adapter, parsed, fileNode: createFileNode(path, true, adapter.id), nodes };
}

const noteModule = (sinks: LinkSinks, from: string, specifier: string, span: SourceSpan, location: ImportLocation) => {
  if (location.state === 'resolved') return;
  sinks.addGap({
    kind: location.state === 'external' ? 'external-module' : location.state === 'unresolved' ? 'unresolved-module' : 'out-of-scope',
    path: from,
    specifier,
    span,
    detail: {
      'out-of-scope': 'Module exists in the revision but outside the indexed scope',
      unresolved: 'Module could not be found in the revision',
      external: 'Package or aliased module is not part of the indexed sources',
    }[location.state],
  });
};

/** Resolves imports and references of adapter-read files by module and name. Names that cannot be resolved become gaps. */
export function linkAdapterFiles(sources: AdapterSource[], context: RevisionContext, sinks: LinkSinks) {
  const byPath = new Map(sources.map((source) => [source.path, source]));
  const unitKey = (source: AdapterSource) => `${source.adapter.id}\0${source.parsed.unit}`;
  const topLevel = new Map<string, Map<string, Array<{ source: AdapterSource; node: GraphNode }>>>();
  const methods = new Map<string, GraphNode>();
  for (const source of sources) {
    const key = unitKey(source);
    source.parsed.symbols.forEach((symbol, index) => {
      const node = source.nodes[index];
      if (symbol.container) methods.set(`${key}\0${symbol.container}\0${symbol.name}`, node);
      else {
        const names = topLevel.get(key) ?? new Map();
        names.set(symbol.name, [...(names.get(symbol.name) ?? []), { source, node }]);
        topLevel.set(key, names);
      }
    });
  }
  const methodOf = (source: AdapterSource, container: string, name: string) => methods.get(`${unitKey(source)}\0${container}\0${name}`);

  const locations = new Map<string, ImportLocation>();
  // These maps belong to this link pass, never to the adapter, process, or another source scope.
  let revisionLocations: Map<LanguageAdapter, Map<string, ImportLocation>> | undefined;
  const locate = (source: AdapterSource, specifier: string) => {
    const adapter = source.adapter;
    if (adapter.locateInRevision) {
      revisionLocations ??= new Map();
      let bySpecifier = revisionLocations.get(adapter);
      if (!bySpecifier) {
        bySpecifier = new Map();
        revisionLocations.set(adapter, bySpecifier);
      }
      const cached = bySpecifier.get(specifier);
      if (cached) return cached;
      const location = adapter.locateInRevision(specifier, context);
      bySpecifier.set(specifier, location);
      return location;
    }
    const key = `${source.path}\0${specifier}`;
    let known = locations.get(key);
    if (!known) {
      known = adapter.locate(source.path, specifier, context);
      locations.set(key, known);
    }
    return known;
  };

  /** Finds a top-level symbol exported by the files of a module, following names the module re-imports. */
  const findExport = (from: AdapterSource, paths: string[], name: string, depth = 0): { source: AdapterSource; node: GraphNode } | undefined => {
    for (const path of paths) {
      const target = byPath.get(path);
      if (!target) continue;
      const crossUnit = unitKey(target) !== unitKey(from);
      const local = topLevel.get(unitKey(target))?.get(name)?.find((entry) => entry.source === target && (!crossUnit || entry.node.exported));
      if (local) return local;
    }
    if (depth >= 3) return undefined;
    for (const path of paths) {
      const target = byPath.get(path);
      if (!target) continue;
      for (const imported of target.parsed.imports) {
        const binding = imported.names.find((entry) => entry.local === name);
        if (!binding) continue;
        const location = locate(target, imported.specifier);
        if (location.state !== 'resolved') continue;
        const found = findExport(from, location.paths, binding.name, depth + 1);
        if (found) return found;
      }
    }
    return undefined;
  };

  const linkedFiles = new Set<string>();
  const addImportEdge = (source: AdapterSource, targetPath: string, span: SourceSpan) => {
    const key = `${source.path}\0${targetPath}`;
    if (targetPath === source.path || linkedFiles.has(key)) return;
    linkedFiles.add(key);
    sinks.addEdge('imports', source.fileNode.id, fileNodeId(targetPath), source.path, span);
  };

  for (const source of sources) {
    const { path, parsed, adapter } = source;
    const modules = new Map<string, { specifier: string; location: ImportLocation }>();
    const named = new Map<string, { specifier: string; name: string; location: ImportLocation; span: SourceSpan }>();
    const wildcards: Array<{ location: ImportLocation }> = [];

    for (const imported of parsed.imports) {
      const location = locate(source, imported.specifier);
      if (location.state !== 'resolved') {
        noteModule(sinks, path, imported.specifier, imported.span, location);
        continue;
      }
      if (!location.package) for (const target of location.paths) addImportEdge(source, target, imported.span);
      if (imported.alias) modules.set(imported.alias, { specifier: imported.specifier, location });
      if (imported.wildcard) wildcards.push({ location });
      for (const entry of imported.names) {
        const found = findExport(source, location.paths, entry.name);
        if (found) {
          addImportEdge(source, found.source.path, imported.span);
          named.set(entry.local, { specifier: imported.specifier, name: entry.name, location, span: imported.span });
          continue;
        }
        const nested = adapter.member?.(imported.specifier, entry.name);
        const nestedLocation = nested ? locate(source, nested) : undefined;
        if (nested && nestedLocation?.state === 'resolved' && nestedLocation.paths.join() !== location.paths.join()) {
          for (const target of nestedLocation.paths) addImportEdge(source, target, imported.span);
          modules.set(entry.local, { specifier: nested, location: nestedLocation });
        } else if (!wildcardOnly(imported)) {
          sinks.addGap({
            kind: 'unresolved-export',
            path,
            specifier: imported.specifier,
            span: imported.span,
            detail: `Module has no export named ${entry.name} in the indexed scope`,
          });
        }
      }
    }

    const typeNamed = (name: string) => {
      const bound = named.get(name);
      if (bound) return findExport(source, bound.location.state === 'resolved' ? bound.location.paths : [], bound.name);
      const unit = topLevel.get(unitKey(source))?.get(name);
      return unit?.find((entry) => entry.source === source) ?? (unit?.length === 1 ? unit[0] : undefined);
    };

    const link = (reference: AdapterReference) => {
      const owner = reference.owner >= 0 ? source.nodes[reference.owner] : source.fileNode;
      const ownerSymbol = reference.owner >= 0 ? parsed.symbols[reference.owner] : undefined;
      const kind: EdgeKind = reference.kind === 'call' ? 'calls' : 'references';
      const connect = (found: { source: AdapterSource; node: GraphNode } | GraphNode | undefined, from?: AdapterSource) => {
        if (!found) return false;
        const node = 'node' in found ? found.node : found;
        const targetPath = 'node' in found ? found.source.path : node.path;
        if (node.id === owner.id && kind !== 'calls') return true;
        sinks.addEdge(kind, owner.id, node.id, path, reference.span);
        if (targetPath !== path && from) addImportEdge(source, targetPath, reference.span);
        return true;
      };

      if (reference.receiver || reference.enclosing) {
        const container = ownerSymbol?.container ?? (ownerSymbol && typeKinds.has(ownerSymbol.kind) ? ownerSymbol.name : undefined);
        if (container && connect(methodOf(source, container, reference.name))) return;
        if (reference.receiver) return;
      }

      if (!reference.qualifier) {
        const bound = named.get(reference.name);
        if (bound && bound.location.state === 'resolved') {
          connect(findExport(source, bound.location.paths, bound.name), source);
          return;
        }
        const unit = topLevel.get(unitKey(source))?.get(reference.name);
        const local = unit?.find((entry) => entry.source === source) ?? (unit?.length === 1 ? unit[0] : undefined);
        if (local) {
          connect(local, source);
          return;
        }
        for (const wildcard of wildcards) {
          if (wildcard.location.state === 'resolved' && connect(findExport(source, wildcard.location.paths, reference.name), source)) return;
        }
        return;
      }

      const segments = reference.qualifier.split('.');
      for (let length = segments.length; length >= 1; length -= 1) {
        const prefix = segments.slice(0, length).join('.');
        let module: { specifier: string; location: ImportLocation } | undefined = modules.get(prefix);
        if (!module) continue;
        for (const rest of segments.slice(length)) {
          const inner: string | undefined = adapter.member?.(module.specifier, rest);
          const location: ImportLocation | undefined = inner ? locate(source, inner) : undefined;
          const before: string = module.location.state === 'resolved' ? module.location.paths.join() : '';
          module = inner && location?.state === 'resolved' && location.paths.join() !== before ? { specifier: inner, location } : undefined;
          if (!module) break;
        }
        if (!module || module.location.state !== 'resolved') return;
        const found = findExport(source, module.location.paths, reference.name);
        if (!connect(found, source)) {
          sinks.addGap({
            kind: 'unresolved-export',
            path,
            specifier: module.specifier,
            span: reference.span,
            detail: `Module has no export named ${reference.name} in the indexed scope`,
          });
        }
        return;
      }

      const type = typeNamed(segments[segments.length - 1]);
      if (type && segments.length === 1 && typeKinds.has(type.node.kind)) connect(methodOf(type.source, type.node.name, reference.name), source);
    };

    parsed.references.forEach(link);
  }
}

const wildcardOnly = (imported: AdapterImport) => imported.wildcard === true && imported.names.length === 0;
