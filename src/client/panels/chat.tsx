import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FileCode, SendHorizontal, Sparkles } from 'lucide-react';
import {
  askQuestion,
  readSource,
  type ChatReply,
  type IndexingState,
  type Citation,
  type RepositorySummary,
} from '../api.ts';
import { type ImpactSelection } from '../impact-graph.ts';
import { citationImpact, citationLabel, errorMessage, inlineSegments, stripCitationMarkers, submitsOnKey } from '../chat-view.ts';
import { useLoad, type Loadable } from '../hooks.ts';
import { shortRevision } from '../format.ts';
import { backoffDelay, isIndexingState } from '../indexing.ts';
import { IndexingNotice } from './indexing.tsx';
import { canSend, rankerNote } from '../state-view.ts';

function CitationSource({ repository, citation }: { repository: RepositorySummary; citation: Citation }) {
  const range = { start: citation.startLine, end: citation.endLine };
  const source = useLoad(
    (signal) => readSource(repository, citation.revision, citation.path, range, signal),
    `citation:${repository.id}:${citation.revision}:${citation.path}:${range.start}:${range.end}`,
  );
  return (
    <section className="edge-source citation-source" aria-label="Cited source">
      <h3>
        <code>{citationLabel(citation)}</code>
      </h3>
      {!source || source.state === 'loading' ? (
        <p role="status">Reading the source…</p>
      ) : source.state === 'error' ? (
        <p role="status">The source for this citation is unavailable.</p>
      ) : (
        <table className="hunk">
          <tbody>
            {source.value.lines.map((line) => (
              <tr key={line.number} className="line line-span">
                <td className="line-number">{line.number}</td>
                <td className="line-text">
                  <code>{line.text}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

interface ChatTurn {
  question: string;
  scope: { merge?: number; path?: string };
  result: Loadable<ChatReply>;
  /** Set while the merge is still being indexed; the question is asked again until it can be answered. */
  waiting?: IndexingState;
}

export function ChatPanel({
  repository,
  merge,
  path,
  onFocusImpact,
}: {
  repository?: RepositorySummary;
  merge?: number;
  path?: string;
  onFocusImpact: (selection: ImpactSelection) => void;
}) {
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [draft, setDraft] = useState('');
  const [open, setOpen] = useState<{ turn: number; citation: number }>();

  const unmounted = useRef(new AbortController());
  useEffect(() => {
    const controller = unmounted.current;
    return () => controller.abort();
  }, []);

  const sending = turns.some((turn) => turn.result.state === 'loading');
  const input = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [turns]);
  const wasSending = useRef(false);
  useEffect(() => {
    if (wasSending.current && !sending && !document.activeElement?.closest('.chat-error')) input.current?.focus();
    wasSending.current = sending;
  }, [sending]);

  const send = (question: string, existing?: number) => {
    if (!repository) return;
    const scope = { ...(merge ? { merge } : {}), ...(path ? { path } : {}) };
    const index = existing ?? turns.length;
    const { signal } = unmounted.current;
    const update = (result: Loadable<ChatReply>, waiting?: IndexingState) =>
      setTurns((previous) => previous.map((turn, position) => (position === index ? { ...turn, result, waiting } : turn)));
    if (existing === undefined) setTurns([...turns, { question, scope, result: { state: 'loading' } }]);
    else update({ state: 'loading' });
    setOpen(undefined);
    const attempt = (waits: number) =>
      askQuestion(repository, question, scope, signal)
        .then((value) => {
          if (signal.aborted) return;
          if (!isIndexingState(value)) return update({ state: 'ready', value });
          update({ state: 'loading' }, value);
          setTimeout(() => !signal.aborted && attempt(waits + 1), backoffDelay(waits));
        })
        .catch((error: unknown) => !signal.aborted && update({ state: 'error', message: errorMessage(error) }));
    attempt(0);
  };

  const ask = (event: FormEvent) => {
    event.preventDefault();
    if (!canSend(!!repository, draft, sending)) return;
    send(draft.trim());
    setDraft('');
  };

  const openCitation = (turn: number, citation: Citation) => {
    setOpen({ turn, citation: citation.id });
    const focus = citationImpact(citation);
    if (focus) onFocusImpact(focus);
  };

  return (
    <div className="chat-panel">
      <p className="chat-scope">
        Scope: {repository ? repository.id : 'no repository'}
        {merge ? ` · PR #${merge}` : ' · no PR selected'}
        {path ? ` · ${path}` : ''}
      </p>
      <div className="chat-scroll" ref={scroller}>
      {!turns.length && (
        <div className="chat-welcome">
          <Sparkles size={20} aria-hidden="true" />
          <h3>Ask about this code</h3>
          <p>Questions are answered from the source at the pinned revisions, and every sentence cites the lines it relies on.</p>
        </div>
      )}
      <ol className="chat-turns" aria-label="Conversation" aria-live="polite">
        {turns.map((turn, index) => (
          <li key={index} className="chat-turn">
            <p className="chat-question">{turn.question}</p>
            {turn.waiting ? (
              <IndexingNotice title="Indexing this merge" state={turn.waiting} />
            ) : turn.result.state === 'loading' ? (
              <p role="status" className="chat-thinking">
                <span className="typing" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                Thinking: reading the source and ranking evidence…
              </p>
            ) : turn.result.state === 'error' ? (
              <div className="chat-error" role="alert">
                <p>{turn.result.message ?? 'The question could not be answered.'}</p>
                <button type="button" disabled={sending} onClick={() => send(turn.question, index)}>
                  Retry
                </button>
              </div>
            ) : (
              <div className="chat-answer">
                {turn.result.value.sentences.map((sentence, position) => (
                  <p key={position} className="chat-sentence">
                    {inlineSegments(stripCitationMarkers(sentence.text)).map((part, at) =>
                      part.code ? <code key={at}>{part.text}</code> : part.text,
                    )}{' '}
                    {sentence.citations.map((id) => {
                      const citation = turn.result.state === 'ready' ? turn.result.value.citations.find((entry) => entry.id === id) : undefined;
                      if (!citation) return null;
                      return (
                        <button
                          key={id}
                          type="button"
                          className="citation"
                          aria-pressed={open?.turn === index && open.citation === id}
                          title={`Open ${citation.symbol} at ${citation.shortRevision}`}
                          onClick={() => openCitation(index, citation)}
                        >
                          <FileCode size={12} aria-hidden="true" />
                          <code>{citationLabel(citation)}</code>
                        </button>
                      );
                    })}
                  </p>
                ))}
                {turn.result.value.citations.length > 0 && (
                  <p className={`ranker-note ranker-${rankerNote(turn.result.value.ranker).kind}`}>
                    {rankerNote(turn.result.value.ranker).text}
                  </p>
                )}
                {turn.result.value.unverified.length > 0 && (
                  <ul className="chat-unverified" aria-label="Not verified">
                    {turn.result.value.unverified.map((note) => (
                      <li key={note}>Not verified: {note}</li>
                    ))}
                  </ul>
                )}
                {repository && open?.turn === index && (
                  <CitationSource
                    repository={repository}
                    citation={turn.result.value.citations.find((entry) => entry.id === open.citation)!}
                  />
                )}
              </div>
            )}
          </li>
        ))}
      </ol>
      </div>
      <form className="chat-composer" onSubmit={ask}>
        <label className="sr-only" htmlFor="chat-input">
          Ask about {merge ? 'this merge' : 'this repository'}
        </label>
        <div className="chat-input-row">
        <textarea
          id="chat-input"
          ref={input}
          rows={2}
          disabled={!repository || sending}
          aria-describedby="chat-hint"
          value={draft}
          maxLength={1000}
          placeholder="Ask a question about the code"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (submitsOnKey(event.key, event.shiftKey, event.nativeEvent.isComposing)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <button type="submit" className="send-button" aria-label={sending ? 'Sending…' : 'Ask'} disabled={!canSend(!!repository, draft, sending)}>
          <SendHorizontal size={16} aria-hidden="true" />
        </button>
        </div>
        <p id="chat-hint" className="chat-note">
          Enter sends. Shift+Enter adds a line.
        </p>
      </form>
    </div>
  );
}
