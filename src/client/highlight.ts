// Syntax colours for fenced code. One light tokenizer covers the common languages; unknown languages are
// still coloured for comments, strings and numbers.

export type TokenKind = 'keyword' | 'string' | 'comment' | 'number' | 'function' | 'plain';
export interface Token {
  text: string;
  kind: TokenKind;
}

const keywords = new Set(
  `abstract as async await break case catch class const continue def default defer del do elif else enum except export extends false final finally fn for from func function go if impl import in instanceof interface is lambda let match mod mut new nil none null of package pass private protected pub public raise return self static struct super switch this throw trait true try type typeof use var void while with yield`.split(/\s+/),
);

const pattern = /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|#[^\n]*|--[^\n]*)|("(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|`(?:\\.|[^`\\])*`?)|(\b\d[\w.]*\b)|([A-Za-z_$][\w$]*)(?=\s*\()|([A-Za-z_$][\w$]*)/g;

const hashComments = new Set(['python', 'py', 'bash', 'sh', 'shell', 'yaml', 'yml', 'ruby', 'rb', 'toml']);

export function highlight(code: string, lang = ''): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  const push = (text: string, kind: TokenKind) => {
    if (!text) return;
    const last = tokens.at(-1);
    if (last?.kind === kind) last.text += text;
    else tokens.push({ text, kind });
  };
  for (const match of code.matchAll(pattern)) {
    const start = match.index!;
    push(code.slice(at, start), 'plain');
    const [text] = match;
    if (match[1] !== undefined) {
      // `#` starts a comment only in languages that use it; `--` only in SQL and Lua.
      const hash = text.startsWith('#');
      const dashes = text.startsWith('--');
      const ok = (!hash || hashComments.has(lang) || !lang) && (!dashes || ['sql', 'lua', 'haskell'].includes(lang));
      if (ok) push(text, 'comment');
      else push(text, 'plain');
    } else if (match[2] !== undefined) push(text, 'string');
    else if (match[3] !== undefined) push(text, 'number');
    else if (match[4] !== undefined) push(text, keywords.has(text) ? 'keyword' : 'function');
    else push(text, keywords.has(text) ? 'keyword' : 'plain');
    at = start + text.length;
  }
  push(code.slice(at), 'plain');
  return tokens;
}
