import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { highlight } from '../highlight.ts';
import { parseMarkdown, type Block, type Inline } from '../markdown.ts';

export interface MarkdownProps {
  source: string;
  /** Renders `[n]` markers as buttons that open the citation. */
  onCite?: (id: number) => void;
  citeable?: (id: number) => boolean;
}

function InlineText({ nodes, onCite, citeable }: { nodes: Inline[] } & Pick<MarkdownProps, 'onCite' | 'citeable'>) {
  return (
    <>
      {nodes.map((node, at) => {
        switch (node.kind) {
          case 'text':
            return node.text;
          case 'code':
            return <code key={at}>{node.text}</code>;
          case 'strong':
            return <strong key={at}><InlineText nodes={node.children} onCite={onCite} citeable={citeable} /></strong>;
          case 'em':
            return <em key={at}><InlineText nodes={node.children} onCite={onCite} citeable={citeable} /></em>;
          case 'link':
            return (
              <a key={at} href={node.href} target="_blank" rel="noopener noreferrer">
                <InlineText nodes={node.children} onCite={onCite} citeable={citeable} />
              </a>
            );
          case 'cite':
            return onCite && citeable?.(node.id) ? (
              <button key={at} type="button" className="cite-mark" aria-label={`Open citation ${node.id}`} onClick={() => onCite(node.id)}>
                {node.id}
              </button>
            ) : (
              `[${node.id}]`
            );
        }
      })}
    </>
  );
}

export function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => undefined);
  };
  return (
    <figure className="md-code">
      <figcaption>
        <span>{lang || 'code'}</span>
        <button type="button" onClick={copy} aria-label={copied ? 'Copied' : `Copy ${lang || 'code'}`}>
          {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          <span aria-live="polite">{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </figcaption>
      <pre tabIndex={0}>
        <code>
          {highlight(code, lang).map((token, at) => (token.kind === 'plain' ? token.text : <span key={at} className={`tok-${token.kind}`}>{token.text}</span>))}
        </code>
      </pre>
    </figure>
  );
}

function Blocks({ blocks, onCite, citeable }: { blocks: Block[] } & Pick<MarkdownProps, 'onCite' | 'citeable'>) {
  const inline = (nodes: Inline[]) => <InlineText nodes={nodes} onCite={onCite} citeable={citeable} />;
  return (
    <>
      {blocks.map((block, at) => {
        switch (block.kind) {
          case 'heading': {
            const Tag = `h${Math.min(6, block.level + 2)}` as 'h3';
            return <Tag key={at}>{inline(block.inline)}</Tag>;
          }
          case 'paragraph':
            return <p key={at}>{inline(block.inline)}</p>;
          case 'code':
            return <CodeBlock key={at} code={block.code} lang={block.lang} />;
          case 'rule':
            return <hr key={at} />;
          case 'quote':
            return <blockquote key={at}><Blocks blocks={block.blocks} onCite={onCite} citeable={citeable} /></blockquote>;
          case 'list': {
            const Tag = block.ordered ? 'ol' : 'ul';
            return (
              <Tag key={at}>
                {block.items.map((item, index) => (
                  <li key={index}>
                    {inline(item.inline)}
                    {item.children.length > 0 && <Blocks blocks={item.children} onCite={onCite} citeable={citeable} />}
                  </li>
                ))}
              </Tag>
            );
          }
          case 'table':
            return (
              <div key={at} className="md-table" tabIndex={0} role="region" aria-label="Table">
                <table>
                  <thead>
                    <tr>{block.header.map((cell, index) => <th key={index}>{inline(cell)}</th>)}</tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, index) => (
                      <tr key={index}>{row.map((cell, position) => <td key={position}>{inline(cell)}</td>)}</tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
        }
      })}
    </>
  );
}

export function Markdown({ source, onCite, citeable }: MarkdownProps) {
  return (
    <div className="markdown">
      <Blocks blocks={parseMarkdown(source)} onCite={onCite} citeable={citeable} />
    </div>
  );
}
