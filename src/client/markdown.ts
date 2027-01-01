// A small Markdown reader for chat answers: headings, lists, tables, quotes, fenced code, inline code,
// emphasis, links and [n] citation markers. It produces a tree; nothing is ever inserted as raw HTML.

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong' | 'em'; children: Inline[] }
  | { kind: 'link'; href: string; children: Inline[] }
  | { kind: 'cite'; id: number };

export type Block =
  | { kind: 'heading'; level: number; inline: Inline[] }
  | { kind: 'paragraph'; inline: Inline[] }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'list'; ordered: boolean; items: { inline: Inline[]; children: Block[] }[] }
  | { kind: 'table'; header: Inline[][]; rows: Inline[][][] }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'rule' };

const safeHref = (href: string) => /^(https?:\/\/|mailto:)/i.test(href.trim());

const inlinePattern = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*(?=\S)([\s\S]+?)\*\*|(?<![\w*])\*(?=\S)([^*]+?)\*(?![\w*])|(?<![\w])_(?=\S)([^_]+?)_(?![\w])|\[([^\]\n]+)\]\(([^)\s]+)\)|\[(\d{1,3})\]/g;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let at = 0;
  const plain = (end: number) => {
    if (end > at) out.push({ kind: 'text', text: text.slice(at, end) });
  };
  for (const match of text.matchAll(inlinePattern)) {
    const start = match.index!;
    plain(start);
    if (match[1] !== undefined) out.push({ kind: 'code', text: match[2].trim() });
    else if (match[3] !== undefined) out.push({ kind: 'strong', children: parseInline(match[3]) });
    else if (match[4] !== undefined || match[5] !== undefined) out.push({ kind: 'em', children: parseInline(match[4] ?? match[5]) });
    else if (match[6] !== undefined) {
      out.push(safeHref(match[7]) ? { kind: 'link', href: match[7], children: parseInline(match[6]) } : { kind: 'text', text: match[6] });
    } else out.push({ kind: 'cite', id: Number(match[8]) });
    at = start + match[0].length;
  }
  plain(text.length);
  return out;
}

const fence = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/;
const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const bullet = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const rule = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const tableSeparator = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => parseInline(cell.trim()));

const indentOf = (line: string) => line.length - line.trimStart().length;

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let at = 0;
  const startsBlock = (line: string) => fence.test(line) || heading.test(line) || bullet.test(line) || rule.test(line) || /^\s{0,3}>/.test(line);
  while (at < lines.length) {
    const line = lines[at];
    if (!line.trim()) {
      at += 1;
      continue;
    }
    const opening = fence.exec(line);
    if (opening) {
      const code: string[] = [];
      at += 1;
      // An unclosed fence runs to the end, which is what a half-streamed answer looks like.
      while (at < lines.length && !new RegExp(`^\\s{0,3}${opening[1][0]}{${opening[1].length},}\\s*$`).test(lines[at])) code.push(lines[at++]);
      at += 1;
      blocks.push({ kind: 'code', lang: opening[2].toLowerCase(), code: code.join('\n') });
      continue;
    }
    const title = heading.exec(line);
    if (title) {
      blocks.push({ kind: 'heading', level: title[1].length, inline: parseInline(title[2]) });
      at += 1;
      continue;
    }
    if (rule.test(line)) {
      blocks.push({ kind: 'rule' });
      at += 1;
      continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      const quoted: string[] = [];
      while (at < lines.length && /^\s{0,3}>/.test(lines[at])) quoted.push(lines[at++].replace(/^\s{0,3}>\s?/, ''));
      blocks.push({ kind: 'quote', blocks: parseMarkdown(quoted.join('\n')) });
      continue;
    }
    if (line.includes('|') && lines[at + 1] !== undefined && tableSeparator.test(lines[at + 1]) && lines[at + 1].includes('-')) {
      const header = cells(line);
      at += 2;
      const rows: Inline[][][] = [];
      while (at < lines.length && lines[at].trim() && lines[at].includes('|')) rows.push(cells(lines[at++]));
      blocks.push({ kind: 'table', header, rows });
      continue;
    }
    const item = bullet.exec(line);
    if (item) {
      const ordered = /\d/.test(item[2]);
      const base = item[1].length;
      const items: { inline: Inline[]; children: Block[] }[] = [];
      while (at < lines.length) {
        const current = bullet.exec(lines[at]);
        if (!current || current[1].length !== base || /\d/.test(current[2]) !== ordered) break;
        at += 1;
        const nested: string[] = [];
        while (at < lines.length && (indentOf(lines[at]) > base || (!lines[at].trim() && lines[at + 1] !== undefined && indentOf(lines[at + 1]) > base))) {
          nested.push(lines[at++].slice(Math.min(indentOf(lines[at - 1]), base + 2)));
        }
        items.push({ inline: parseInline(current[3]), children: nested.length ? parseMarkdown(nested.join('\n')) : [] });
        while (at < lines.length && !lines[at].trim() && lines[at + 1] !== undefined && bullet.test(lines[at + 1])) at += 1;
      }
      blocks.push({ kind: 'list', ordered, items });
      continue;
    }
    const paragraph: string[] = [];
    while (at < lines.length && lines[at].trim() && (!paragraph.length || !startsBlock(lines[at]))) paragraph.push(lines[at++].trim());
    blocks.push({ kind: 'paragraph', inline: parseInline(paragraph.join(' ')) });
  }
  return blocks;
}


/** Citation markers represented by the rendered Markdown tree, excluding literal code. */
export function renderedCitationIds(blocks: readonly Block[]): ReadonlySet<number> {
  const ids = new Set<number>();
  const visitInline = (nodes: readonly Inline[]) => {
    for (const node of nodes) {
      switch (node.kind) {
        case 'cite':
          ids.add(node.id);
          break;
        case 'strong':
        case 'em':
        case 'link':
          visitInline(node.children);
          break;
        case 'text':
        case 'code':
          break;
      }
    }
  };
  const visitBlocks = (nodes: readonly Block[]) => {
    for (const block of nodes) {
      switch (block.kind) {
        case 'paragraph':
        case 'heading':
          visitInline(block.inline);
          break;
        case 'list':
          for (const item of block.items) {
            visitInline(item.inline);
            visitBlocks(item.children);
          }
          break;
        case 'quote':
          visitBlocks(block.blocks);
          break;
        case 'table':
          for (const cell of block.header) visitInline(cell);
          for (const row of block.rows) for (const cell of row) visitInline(cell);
          break;
        case 'code':
        case 'rule':
          break;
      }
    }
  };
  visitBlocks(blocks);
  return ids;
}
