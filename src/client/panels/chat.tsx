import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  askQuestion,
  readSource,
  type ChatReply,
  type IndexingState,
  type Citation,
  type RepositorySummary,
} from '../api.ts';
import { type ImpactSelection } from '../impact-graph.ts';
import { citationImpact, citationLabel, stripCitationMarkers, submitsOnKey } from '../chat-view.ts';
import { useLoad, type Loadable } from '../hooks.ts';
import { shortRevision } from '../format.ts';
import { backoffDelay, isIndexingState } from '../indexing.ts';
import { IndexingNotice } from './indexing.tsx';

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

  const ask = (event: FormEvent) => {
    event.preventDefault();
    const question = draft.trim();
    if (!repository || !question) return;
    const index = turns.length;
    const { signal } = unmounted.current;
    const update = (result: Loadable<ChatReply>, waiting?: IndexingState) =>
      setTurns((previous) => previous.map((turn, position) => (position === index ? { ...turn, result, waiting } : turn)));
    setTurns([...turns, { question, result: { state: 'loading' } }]);
    setDraft('');
    setOpen(undefined);
    const attempt = (waits: number) =>
      askQuestion(repository, question, { ...(merge ? { merge } : {}), ...(path ? { path } : {}) }, signal)
        .then((value) => {
          if (signal.aborted) return;
          if (!isIndexingState(value)) return update({ state: 'ready', value });
          update({ state: 'loading' }, value);
          setTimeout(() => !signal.aborted && attempt(waits + 1), backoffDelay(waits));
        })
        .catch(() => !signal.aborted && update({ state: 'error' }));
    attempt(0);
  };

  const openCitation = (turn: number, citation: Citation) => {
    setOpen({ turn, citation: citation.id });
    const focus = citationImpact(citation);
    if (focus) onFocusImpact(focus);
  };

  return (
    <>
      <p className="chat-scope">
        Scope: {repository ? repository.id : 'no repository'}
        {merge ? ` · PR #${merge}` : ' · no PR selected'}
        {path ? ` · ${path}` : ''}
      </p>
      <ol className="chat-turns" aria-label="Conversation">
        {turns.map((turn, index) => (
          <li key={index} className="chat-turn">
            <p className="chat-question">{turn.question}</p>
            {turn.waiting ? (
              <IndexingNotice title="Indexing this merge" state={turn.waiting} />
            ) : turn.result.state === 'loading' ? (
              <p role="status">Reading the source…</p>
            ) : turn.result.state === 'error' ? (
              <p role="status">The question could not be answered.</p>
            ) : (
              <div className="chat-answer">
                {turn.result.value.sentences.map((sentence, position) => (
                  <p key={position} className="chat-sentence">
                    {stripCitationMarkers(sentence.text)}{' '}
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
                          <code>{citationLabel(citation)}</code>
                        </button>
                      );
                    })}
                  </p>
                ))}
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
      <form onSubmit={ask}>
        <label className="filter" htmlFor="chat-input">
          Ask about {merge ? 'this merge' : 'this repository'}
        </label>
        <textarea
          id="chat-input"
          rows={3}
          disabled={!repository}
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
        <button type="submit" disabled={!repository || !draft.trim()}>
          Ask
        </button>
      </form>
      <p id="chat-note" className="chat-note">
        Every answer sentence cites source lines at a pinned revision.
      </p>
    </>
  );
}
