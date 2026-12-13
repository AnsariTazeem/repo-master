import { posix } from 'node:path';
import { createFileNode, fileNodeId, parseFile, type ParsedFile } from './parse-file.ts';
import { linkAdapterFiles, type AdapterSource } from './adapter-graph.ts';
import { adapterConfigured } from './languages/index.ts';
import { parseSource, type SourceParse } from './parse-cache.ts';
import { isSourcePath } from './revision-files.ts';
import { componentScript, markupReferences, resolveFileReference, stylesheetReferences, type FileReference } from './references.ts';
import { fileKind } from './file-kinds.ts';
import type { CoverageGap, EdgeBasis, EdgeKind, GraphEdge, GraphFacts, GraphNode, SourceSpan } from './types.ts';

export interface InputFile {
  path: string;
  /** Source text at the pinned revision. Absent when the blob could not be read as text. */
  text?: string;
  /** The file's parse from an earlier read of the same blob; used instead of `text` for source files. */
  parsed?: SourceParse;
  skipped?: string;
}

type ModuleResolution =
  | { state: 'resolved'; path: string }
  | { state: 'out-of-scope' | 'unresolved' | 'external' };

const sourceSwaps: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
const probeExtensions = ['.ts', '.tsx', '.d.ts', '.mts', '.cts', '.js', '.jsx'];

/** Finds the files a package name or path alias points at in a monorepo. */
export interface WorkspaceLocator {
  locate(from: string, specifier: string): string[];
  /** Package names and path aliases that point at a file. */
  specifiersFor?(file: string): string[];
}

/**
 * Builds the graph for a set of files read at one revision. `revisionPaths` lists every path
 * in the revision so references to files outside the indexed scope can be told apart from missing ones.
 */
export function buildGraph(files: InputFile[], revisionPaths: Iterable<string>, workspace?: WorkspaceLocator): GraphFacts {
  const inRevision = new Set(revisionPaths);
  const ordered = [...files].sort((left, right) => (left.path < right.path ? -1 : 1));
  const scope = new Set(ordered.map((file) => file.path));
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const gaps: CoverageGap[] = [];
  const parsedFiles = new Map<string, ParsedFile>();
  const adapterSources: AdapterSource[] = [];

  for (const file of ordered) {
    let parse = file.parsed;
    let failed = false;
    if (!parse && file.text !== undefined) {
      try {
        parse = parseSource(file.path, file.text);
      } catch {
        failed = true;
      }
    }
    if (failed) {
      nodes.push(createFileNode(file.path, false));
      gaps.push({ kind: 'unreadable-file', path: file.path, detail: `File could not be parsed as ${adapterConfigured(file.path)?.name ?? 'source'}` });
    } else if (parse?.kind === 'adapter') {
      adapterSources.push(parse.source);
      nodes.push(parse.source.fileNode, ...parse.source.nodes);
    } else if (parse?.kind === 'script') {
      parsedFiles.set(file.path, parse.parsed);
      nodes.push(parse.parsed.fileNode, ...parse.parsed.symbols);
    } else {
      nodes.push(createFileNode(file.path, false));
      if (!file.skipped && file.text !== undefined && adapterConfigured(file.path)) {
        gaps.push({ kind: 'unreadable-file', path: file.path, detail: `File was not read: ${adapterConfigured(file.path)!.name} support is not loaded` });
      }
      if (file.skipped) gaps.push({ kind: 'unreadable-file', path: file.path, detail: `File was not read: ${file.skipped}` });
    }
  }

  const resolutions = new Map<string, ModuleResolution>();
  const resolveModule = (from: string, specifier: string): ModuleResolution => {
    const key = `${from}\0${specifier}`;
    const known = resolutions.get(key);
    if (known) return known;
    const result = locateModule(from, specifier, inRevision, scope, workspace);
    resolutions.set(key, result);
    return result;
  };

  const addEdge = (kind: EdgeKind, source: string, target: string, path: string, span: SourceSpan, basis: EdgeBasis = 'syntax') =>
    edges.push({ kind, source, target, path, span, basis });
  const addGap = (gap: CoverageGap) => gaps.push(gap);

  type ExportResult = { id: string } | { typeOnly: true } | undefined;
  const resolveExport = (path: string, name: string, seen = new Set<string>()): ExportResult => {
    const key = `${path}#${name}`;
    const parsed = parsedFiles.get(path);
    if (!parsed || seen.has(key)) return undefined;
    seen.add(key);
    const direct = parsed.exports.get(name);
    if (direct) return { id: direct };
    if (parsed.typeExports.has(name)) return { typeOnly: true };
    for (const reexport of parsed.reexports) {
      if (reexport.exportName !== name || reexport.importedName === '*') continue;
      const module = resolveModule(path, reexport.specifier);
      if (module.state === 'resolved') {
        const found = resolveExport(module.path, reexport.importedName, seen);
        if (found) return found;
      }
    }
    if (name === 'default') return undefined;
    for (const reexport of parsed.reexports) {
      if (reexport.exportName !== '*') continue;
      const module = resolveModule(path, reexport.specifier);
      if (module.state === 'resolved') {
        const found = resolveExport(module.path, name, seen);
        if (found) return found;
      }
    }
    return undefined;
  };

  /** Records a gap for a module reference that did not resolve inside the scope. */
  const noteModule = (from: string, specifier: string, span: SourceSpan, resolution: ModuleResolution) => {
    if (resolution.state === 'resolved') return;
    const detail = {
      'out-of-scope': 'Module exists in the revision but outside the indexed scope',
      unresolved: 'Module could not be found in the revision',
      external: 'Package or aliased module is not part of the indexed sources',
    }[resolution.state];
    addGap({ kind: resolution.state === 'external' ? 'external-module' : resolution.state === 'unresolved' ? 'unresolved-module' : 'out-of-scope', path: from, specifier, span, detail });
  };

  /** Edge target for an export of a resolved module: its symbol when known, otherwise the file. */
  const targetFor = (module: string, exportName: string, from: string, specifier: string, span: SourceSpan) => {
    const found = resolveExport(module, exportName);
    if (found && 'id' in found) return { target: found.id, basis: 'syntax' as EdgeBasis };
    if (!found && parsedFiles.has(module)) {
      addGap({ kind: 'unresolved-export', path: from, specifier, span, detail: `Module has no export named ${exportName} in the indexed scope` });
    }
    return { target: fileNodeId(module), basis: 'file' as EdgeBasis };
  };

  for (const parsed of parsedFiles.values()) {
    const { path } = parsed;
    const symbolsByName = new Map(parsed.symbols.map((symbol) => [symbol.name, symbol]));

    for (const declaration of parsed.importDeclarations) {
      const resolution = resolveModule(path, declaration.specifier);
      if (resolution.state === 'resolved') addEdge('imports', parsed.fileNode.id, fileNodeId(resolution.path), path, declaration.span);
      else noteModule(path, declaration.specifier, declaration.span, resolution);
    }

    for (const reexport of parsed.reexports) {
      const resolution = resolveModule(path, reexport.specifier);
      if (resolution.state !== 'resolved') {
        noteModule(path, reexport.specifier, reexport.span, resolution);
        continue;
      }
      if (reexport.importedName === '*' || reexport.typeOnly) {
        addEdge('reexports', parsed.fileNode.id, fileNodeId(resolution.path), path, reexport.span, 'file');
        continue;
      }
      const { target, basis } = targetFor(resolution.path, reexport.importedName, path, reexport.specifier, reexport.span);
      addEdge('reexports', parsed.fileNode.id, target, path, reexport.span, basis);
    }

    for (const dynamic of parsed.dynamicImports) {
      const resolution = resolveModule(path, dynamic.specifier);
      if (resolution.state !== 'resolved') {
        noteModule(path, dynamic.specifier, dynamic.span, resolution);
        continue;
      }
      if (dynamic.lazy) {
        const { target, basis } = targetFor(resolution.path, 'default', path, dynamic.specifier, dynamic.span);
        addEdge('lazy-imports', dynamic.owner, target, path, dynamic.span, basis);
      } else addEdge('imports', dynamic.owner, fileNodeId(resolution.path), path, dynamic.span);
    }
    for (const use of parsed.fileUses) {
      if (use.kind === 'requires') {
        const resolution = resolveModule(path, use.specifier);
        if (resolution.state === 'resolved') addEdge('requires', use.owner, fileNodeId(resolution.path), path, use.span, 'file');
        else noteModule(path, use.specifier, use.span, resolution);
      } else {
        const target = resolveFileReference(path, use.kind, use.specifier, scope);
        if (target) addEdge('asset-urls', use.owner, fileNodeId(target), path, use.span, 'file');
      }
    }
    for (const span of parsed.computedImports) {
      addGap({ kind: 'dynamic-import', path, span, detail: 'Dynamic import target is not a string literal' });
    }

    for (const use of parsed.uses) {
      const local = symbolsByName.get(use.name);
      const lazy = parsed.lazyBindings.get(use.name);
      const binding = parsed.imports.get(use.name);
      if (local && lazy && !use.member) {
        const resolution = resolveModule(path, lazy.specifier);
        if (resolution.state !== 'resolved') continue;
        const found = resolveExport(resolution.path, 'default');
        if (found && 'id' in found) addEdge(use.kind, use.owner, found.id, path, use.span, 'lazy-binding');
        else addEdge(use.kind, use.owner, fileNodeId(resolution.path), path, use.span, 'file');
      } else if (local && !use.member) {
        if (local.id !== use.owner || use.kind === 'calls') addEdge(use.kind, use.owner, local.id, path, use.span);
      } else if (binding) {
        const resolution = resolveModule(path, binding.specifier);
        if (resolution.state !== 'resolved') continue;
        const exportName = use.member ?? binding.imported;
        if (binding.imported === '*' && !use.member) continue;
        if (binding.imported !== '*' && use.member) continue;
        const { target, basis } = targetFor(resolution.path, exportName, path, binding.specifier, use.span);
        addEdge(use.kind, use.owner, target, path, use.span, basis);
      }
    }
  }

  for (const file of ordered) {
    if (file.text === undefined || isSourcePath(file.path)) continue;
    const kind = fileKind(file.path);
    const source = fileNodeId(file.path);
    const link = (references: FileReference[], relativeOnly = false) => {
      for (const reference of references) {
        if (relativeOnly && !reference.specifier.startsWith('.')) continue;
        const target = resolveFileReference(file.path, reference.kind, reference.specifier, scope);
        if (target) addEdge(reference.kind, source, fileNodeId(target), file.path, reference.span, 'file');
      }
    };
    if (kind === 'style') link(stylesheetReferences(file.text));
    else if (kind === 'markup') {
      const component = /\.(?:vue|svelte)$/.test(file.path);
      link(markupReferences(file.text), component);
      const script = component ? componentScript(file.text) : undefined;
      if (script !== undefined) {
        const parsed = parseFile(`${file.path}.ts`, script);
        for (const declaration of parsed.importDeclarations) {
          const resolution = resolveModule(file.path, declaration.specifier);
          if (resolution.state === 'resolved') addEdge('imports', source, fileNodeId(resolution.path), file.path, declaration.span);
        }
        for (const dynamic of parsed.dynamicImports) {
          const resolution = resolveModule(file.path, dynamic.specifier);
          if (resolution.state === 'resolved') addEdge(dynamic.lazy ? 'lazy-imports' : 'imports', source, fileNodeId(resolution.path), file.path, dynamic.span, dynamic.lazy ? 'file' : 'syntax');
        }
        for (const use of parsed.fileUses) {
          if (use.kind === 'requires') {
            const resolution = resolveModule(file.path, use.specifier);
            if (resolution.state === 'resolved') addEdge('requires', source, fileNodeId(resolution.path), file.path, use.span, 'file');
          } else {
            const target = resolveFileReference(file.path, use.kind, use.specifier, scope);
            if (target) addEdge('asset-urls', source, fileNodeId(target), file.path, use.span, 'file');
          }
        }
      }
    }
  }

  linkAdapterFiles(adapterSources, { revisionPaths: inRevision, scope }, { addEdge, addGap });

  return { nodes, edges, gaps };
}

function locateModule(from: string, specifier: string, inRevision: Set<string>, scope: Set<string>, workspace?: WorkspaceLocator): ModuleResolution {
  const relative = specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..';
  if (!relative) {
    const bases = workspace?.locate(from, specifier) ?? [];
    const found = bases.flatMap(moduleCandidates).find((candidate) => inRevision.has(candidate));
    if (!found) return { state: 'external' };
    return scope.has(found) ? { state: 'resolved', path: found } : { state: 'out-of-scope' };
  }
  const base = posix.normalize(posix.join(posix.dirname(from), specifier));
  if (base.startsWith('../') || base === '..') return { state: 'unresolved' };
  const found = moduleCandidates(base).find((candidate) => inRevision.has(candidate));
  if (!found) return { state: 'unresolved' };
  return scope.has(found) ? { state: 'resolved', path: found } : { state: 'out-of-scope' };
}

/** Files a module path may name, most specific first. */
function moduleCandidates(base: string): string[] {
  const stem = posix.extname(base);
  return [
    ...(sourceSwaps[stem] ?? []).map((extension) => base.slice(0, -stem.length) + extension),
    base,
    ...probeExtensions.map((extension) => base + extension),
    ...probeExtensions.map((extension) => `${base}/index${extension}`),
  ];
}
