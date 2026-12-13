// Finds the references one text file makes to other files: stylesheet imports and urls, page scripts, styles, images
// and links, and the script blocks of Vue and Svelte components. Each reference carries the span of its source line.
import { posix } from 'node:path';
import type { EdgeKind, SourceSpan } from './types.ts';

export interface FileReference {
  kind: EdgeKind;
  specifier: string;
  span: SourceSpan;
}

/** Replaces comments with spaces of the same length and line breaks, so offsets and lines stay valid. */
const blank = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
const blankHtml = (text: string) => text.replace(/<!--[\s\S]*?-->/g, (match) => match.replace(/[^\n]/g, ' '));

function spanner(text: string) {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) if (text[index] === '\n') starts.push(index + 1);
  return (startOffset: number, endOffset: number): SourceSpan => {
    const locate = (offset: number) => {
      let low = 0;
      let high = starts.length - 1;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (starts[middle] <= offset) low = middle;
        else high = middle - 1;
      }
      return { line: low + 1, column: offset - starts[low] + 1 };
    };
    const start = locate(startOffset);
    const end = locate(endOffset);
    return { startLine: start.line, startColumn: start.column, endLine: end.line, endColumn: end.column, startOffset, endOffset };
  };
}

/** True for a path that points into the repository, not at a URL, a data URI, an anchor or a package. */
export function isLocalReference(specifier: string) {
  const value = specifier.trim();
  return value.length > 0 && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|~|@|\$|\{|<)/i.test(value) && !value.includes('${');
}

const stripQuery = (specifier: string) => specifier.trim().replace(/[?#].*$/, '');

/** `@import`, `@use`, `@forward` and local `url(...)` in CSS, SCSS, Sass and Less. */
export function stylesheetReferences(text: string): FileReference[] {
  const clean = blank(text);
  const at = spanner(text);
  const found: FileReference[] = [];
  const add = (kind: EdgeKind, specifier: string, start: number, end: number) => {
    if (isLocalReference(specifier)) found.push({ kind, specifier: stripQuery(specifier), span: at(start, end) });
  };
  const rules = /@(?:import|use|forward)\s+(?:\([^)]*\)\s*)?(?:url\(\s*)?(['"])([^'"\n]+)\1/g;
  for (let match = rules.exec(clean); match; match = rules.exec(clean)) {
    add('css-imports', match[2], match.index, match.index + match[0].length);
  }
  const bareImports = /@import\s+url\(\s*([^'")\s]+)\s*\)/g;
  for (let match = bareImports.exec(clean); match; match = bareImports.exec(clean)) {
    add('css-imports', match[1], match.index, match.index + match[0].length);
  }
  const urls = /(?<!@import\s)url\(\s*(?:(['"])([^'"\n]+)\1|([^'")\s]+))\s*\)/g;
  for (let match = urls.exec(clean); match; match = urls.exec(clean)) {
    const before = clean.slice(Math.max(0, match.index - 12), match.index);
    if (/@import\s+$/.test(before)) continue;
    add('css-urls', match[2] ?? match[3], match.index, match.index + match[0].length);
  }
  return found.sort((left, right) => left.span.startOffset - right.span.startOffset);
}

const attribute = (tag: string, name: string) =>
  new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);

/** `<script src>`, `<link href>`, `<img src>`, `<source src>` and `<a href>` with local paths. */
export function markupReferences(text: string): FileReference[] {
  const clean = blankHtml(text);
  const at = spanner(text);
  const found: FileReference[] = [];
  const tags = /<(script|link|img|source|a)\b([^>]*)>/gi;
  for (let match = tags.exec(clean); match; match = tags.exec(clean)) {
    const name = match[1].toLowerCase();
    const attributeName = name === 'link' || name === 'a' ? 'href' : 'src';
    const read = attribute(match[2], attributeName);
    const value = read?.[1] ?? read?.[2] ?? read?.[3];
    if (value === undefined || !isLocalReference(value)) continue;
    const kind: EdgeKind =
      name === 'script' ? 'html-scripts' : name === 'a' ? 'html-links' : name === 'link' ? (/stylesheet/i.test(attribute(match[2], 'rel')?.[0] ?? '') ? 'html-styles' : 'html-assets') : 'html-assets';
    found.push({ kind, specifier: stripQuery(value), span: at(match.index, match.index + match[0].length) });
  }
  return found;
}

/** Script blocks of a Vue or Svelte component with everything else blanked, so parsed spans match the component. */
export function componentScript(text: string): string | undefined {
  let found = false;
  const masked = text.replace(/[^\n]/g, ' ');
  const chars = masked.split('');
  const blocks = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  for (let match = blocks.exec(text); match; match = blocks.exec(text)) {
    const start = match.index + match[0].indexOf('>') + 1;
    for (let offset = 0; offset < match[1].length; offset += 1) chars[start + offset] = text[start + offset];
    found = true;
  }
  return found ? chars.join('') : undefined;
}

/** Style files an import of `base` may name: partials, other extensions and index files, most specific first. */
export function styleCandidates(base: string): string[] {
  const directory = posix.dirname(base);
  const name = posix.basename(base);
  const extension = posix.extname(name);
  const stems = extension ? [name] : ['.scss', '.sass', '.css', '.less'].map((suffix) => name + suffix);
  const partial = (file: string) => posix.join(directory, `_${file}`);
  return [
    base,
    ...stems.map((file) => posix.join(directory, file)),
    ...stems.map(partial),
    ...['.scss', '.sass', '.css', '.less'].flatMap((suffix) => [`${base}/_index${suffix}`, `${base}/index${suffix}`]),
  ].map((path) => posix.normalize(path));
}

/** The file a reference points at, when it is one of `known`. Root-relative references are tried from the repository root. */
export function resolveFileReference(from: string, kind: EdgeKind, specifier: string, known: ReadonlySet<string>): string | undefined {
  const rooted = specifier.startsWith('/');
  const base = posix.normalize(rooted ? specifier.slice(1) : posix.join(posix.dirname(from), specifier));
  if (base.startsWith('..')) return undefined;
  const candidates = kind === 'css-imports' ? styleCandidates(base) : [base];
  if (rooted) candidates.push(...candidates.map((candidate) => posix.join('public', candidate)));
  return candidates.find((candidate) => known.has(candidate) && candidate !== from);
}
