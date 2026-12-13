// Line-by-line syntax classes for the text file kinds of a diff: stylesheets, pages, JSON, YAML and Markdown.
export type SyntaxLanguage = 'css' | 'html' | 'json' | 'yaml' | 'markdown';

export interface SyntaxSegment {
  text: string;
  /** Token class, absent for plain text. */
  kind?: 'comment' | 'string' | 'number' | 'keyword' | 'key' | 'tag' | 'attribute' | 'heading' | 'code' | 'at-rule';
}

const extensions: Record<string, SyntaxLanguage> = {
  css: 'css', scss: 'css', sass: 'css', less: 'css',
  html: 'html', htm: 'html', vue: 'html', svelte: 'html', xml: 'html', svg: 'html',
  json: 'json', jsonc: 'json', json5: 'json',
  yml: 'yaml', yaml: 'yaml', toml: 'yaml', ini: 'yaml',
  md: 'markdown', mdx: 'markdown',
};

/** The highlighting language of a path, when there is one. */
export function syntaxLanguage(path: string): SyntaxLanguage | undefined {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? extensions[name.slice(dot + 1).toLowerCase()] : undefined;
}

type Rule = [RegExp, NonNullable<SyntaxSegment['kind']>];

const quoted = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'`;
const rules: Record<SyntaxLanguage, Rule[]> = {
  css: [
    [/\/\*.*?(?:\*\/|$)/y, 'comment'],
    [new RegExp(quoted, 'y'), 'string'],
    [/@[\w-]+/y, 'at-rule'],
    [/--?[A-Za-z_][\w-]*(?=\s*:)/y, 'key'],
    [/[A-Za-z-]+(?=\s*:\s)/y, 'key'],
    [/#[0-9a-fA-F]{3,8}\b|-?\d*\.?\d+(?:px|r?em|%|vh|vw|ms|s|deg|fr)?\b/y, 'number'],
  ],
  html: [
    [/<!--.*?(?:-->|$)/y, 'comment'],
    [/<\/?[A-Za-z][\w:.-]*/y, 'tag'],
    [new RegExp(quoted, 'y'), 'string'],
    [/[\w:@.-]+(?==)/y, 'attribute'],
  ],
  json: [
    [new RegExp(`(?:${quoted})(?=\\s*:)`, 'y'), 'key'],
    [new RegExp(quoted, 'y'), 'string'],
    [/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y, 'number'],
    [/\b(?:true|false|null)\b/y, 'keyword'],
    [/\/\/.*/y, 'comment'],
  ],
  yaml: [
    [/#.*/y, 'comment'],
    [new RegExp(`(?:${quoted}|[\\w.\\-/\\[\\]]+)(?=\\s*[:=](?:\\s|$|\\s*[\\[{"']))`, 'y'), 'key'],
    [new RegExp(quoted, 'y'), 'string'],
    [/-?\d+(?:\.\d+)?\b/y, 'number'],
    [/\b(?:true|false|null|yes|no|on|off)\b/y, 'keyword'],
  ],
  markdown: [
    [/^#{1,6}\s.*$/y, 'heading'],
    [/`[^`]*`/y, 'code'],
    [/\*\*[^*]+\*\*/y, 'keyword'],
    [/\[[^\]]*\]\([^)]*\)/y, 'string'],
  ],
};

/** Splits one line of text into plain and classified segments. */
export function highlightLine(language: SyntaxLanguage, text: string): SyntaxSegment[] {
  const segments: SyntaxSegment[] = [];
  let plain = '';
  const flush = () => {
    if (plain) segments.push({ text: plain });
    plain = '';
  };
  for (let index = 0; index < text.length; ) {
    let matched = false;
    for (const [pattern, kind] of rules[language]) {
      pattern.lastIndex = index;
      const found = pattern.exec(text);
      if (found && found[0].length > 0) {
        flush();
        segments.push({ text: found[0], kind });
        index += found[0].length;
        matched = true;
        break;
      }
    }
    if (!matched) {
      plain += text[index];
      index += 1;
    }
  }
  flush();
  return segments;
}
