import { gunzipSync, gzipSync } from 'node:zlib';
import { type AdapterSource, parseAdapterFile } from './adapter-graph.ts';
import { adapterConfigured, adapterFor } from './languages/index.ts';
import { type ParsedFile, parseFile } from './parse-file.ts';
import { isSourcePath } from './source-paths.ts';
import type { GraphNode } from './types.ts';

/** What reading one source file produces, before any module is resolved. It depends only on the file's path and contents. */
export type SourceParse = { kind: 'script'; parsed: ParsedFile } | { kind: 'adapter'; source: AdapterSource };

/** Parses a source file with the reader for its language, or returns undefined when no reader applies. Parse errors are thrown. */
export function parseSource(path: string, text: string): SourceParse | undefined {
  const adapter = adapterFor(path);
  if (adapter) return { kind: 'adapter', source: parseAdapterFile(path, text, adapter) };
  if (isSourcePath(path) && !adapterConfigured(path)) return { kind: 'script', parsed: parseFile(path, text) };
  return undefined;
}

interface ScriptJson {
  path: string;
  fileNode: GraphNode;
  symbols: GraphNode[];
  exports: Array<[string, string]>;
  typeExports: string[];
  imports: Array<[string, ParsedFile['imports'] extends Map<string, infer V> ? V : never]>;
  importDeclarations: ParsedFile['importDeclarations'];
  reexports: ParsedFile['reexports'];
  lazyBindings: Array<[string, ParsedFile['importDeclarations'][number]]>;
  dynamicImports: ParsedFile['dynamicImports'];
  computedImports: ParsedFile['computedImports'];
  fileUses: ParsedFile['fileUses'];
  uses: ParsedFile['uses'];
}

/** Compact bytes for a parse, to store under the blob it came from. */
export function encodeParse(parse: SourceParse): Buffer {
  if (parse.kind === 'adapter') {
    const { path, parsed, fileNode, nodes } = parse.source;
    return gzipSync(JSON.stringify({ kind: 'adapter', path, parsed, fileNode, nodes }));
  }
  const file = parse.parsed;
  const json: ScriptJson = {
    ...file,
    exports: [...file.exports],
    typeExports: [...file.typeExports],
    imports: [...file.imports],
    lazyBindings: [...file.lazyBindings],
  };
  return gzipSync(JSON.stringify({ kind: 'script', ...json }));
}

/** Rebuilds a parse stored by `encodeParse`; undefined when it cannot be read back for the path. */
export function decodeParse(path: string, bytes: Uint8Array): SourceParse | undefined {
  try {
    const data = JSON.parse(gunzipSync(bytes).toString('utf8')) as { kind: 'script' | 'adapter' } & Record<string, unknown>;
    if (data.path !== path) return undefined;
    if (data.kind === 'adapter') {
      const adapter = adapterConfigured(path);
      if (!adapter) return undefined;
      const { parsed, fileNode, nodes } = data as unknown as Omit<AdapterSource, 'adapter' | 'path'>;
      return { kind: 'adapter', source: { path, adapter, parsed, fileNode, nodes } };
    }
    const { kind: _kind, ...json } = data as unknown as ScriptJson & { kind: string };
    return {
      kind: 'script',
      parsed: {
        ...json,
        exports: new Map(json.exports),
        typeExports: new Set(json.typeExports),
        imports: new Map(json.imports),
        lazyBindings: new Map(json.lazyBindings),
      },
    };
  } catch {
    return undefined;
  }
}
