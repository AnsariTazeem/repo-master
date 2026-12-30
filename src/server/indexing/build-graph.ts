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

import { createScriptLinker, type WorkspaceLocator } from './script-link.ts';
export type { WorkspaceLocator } from './script-link.ts';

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

  const addEdge = (kind: EdgeKind, source: string, target: string, path: string, span: SourceSpan, basis: EdgeBasis = 'syntax') =>
    edges.push({ kind, source, target, path, span, basis });
  const addGap = (gap: CoverageGap) => gaps.push(gap);

  const { resolveModule, linkScriptFile } = createScriptLinker(inRevision, scope, parsedFiles, { addEdge, addGap }, workspace);
  for (const parsed of parsedFiles.values()) linkScriptFile(parsed);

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

