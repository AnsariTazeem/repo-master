import { useEffect, useImperativeHandle, useMemo, useRef, useState, type FormEvent, type Ref, type RefObject } from 'react';
import { ArrowRight, ArrowUp, ChevronDown, Plus, Square, Wrench } from 'lucide-react';
import { streamChat, type Citation, type IndexingState, type RepositorySummary } from '../api.ts';
import { citationLabel, citationSourceUrl, errorMessage, submitsOnKey } from '../chat-view.ts';
import { applyEvent, historyFor, loadThread, saveThread, threadKey, type ThreadMessage } from '../chat-thread.ts';
import { backoffDelay } from '../indexing.ts';
import { IndexingNotice } from './indexing.tsx';
import { Markdown } from './markdown.tsx';
import { workspaceStore } from '../store.ts';
import { canSend } from '../state-view.ts';
import { repositoryAccessCurrent, subscribeRepositoryAccessLoss } from '../repository-access.ts';
import './chat-notebook.css';

const storage = (): Storage | undefined => {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
};

// Verified threads are visit memory only and never share old slug-only browser
// storage. Already-delivered v1 local history is intentionally not read; older
// user data is not silently erased by this local candidate.
const scopedThreads=new Map<string,string>();
const scopeStorage={
  getItem:(key:string)=>scopedThreads.get(key)??null,
  setItem:(key:string,value:string)=>{scopedThreads.set(key,value);},
  removeItem:(key:string)=>{scopedThreads.delete(key);},
};
subscribeRepositoryAccessLoss((id,scope)=>{
  for(const key of scopedThreads.keys())if(key.startsWith('repo-master:chat:v1:'+id+':scope:')&&(!scope||key.includes(':scope:'+scope+':')))scopedThreads.delete(key);
});
const threadStorage=(repository:RepositorySummary|undefined)=>repository?.accessScope?scopeStorage:storage();
let counter = 0;
const newId = () => `m${Date.now().toString(36)}${(counter += 1)}`;

/** Marks the nodes of a cited file on the map while the pointer or focus is on its chip. */
function highlightPath(path: string | undefined) {
  workspaceStore().getState().setCitedPath(path);
  document.querySelectorAll('.is-cited').forEach((element) => element.classList.remove('is-cited'));
  if (!path) return;
  document.querySelectorAll<HTMLElement>('[data-path]').forEach((element) => {
    if (element.dataset.path === path) element.classList.add('is-cited');
  });
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

function CitationChips({ citations, onOpenDiff, onSource, hasDiff }: { citations: Citation[]; onOpenDiff?: (citation: Citation) => void; onSource: (citation: Citation) => void; hasDiff: (path: string) => boolean }) {
  if (!citations.length) return null;
  return (
    <div className="chat-sources">
      <span className="chat-source-label" aria-hidden="true">Sources</span>
      <ul className="citation-chips" aria-label="Sources">
        {citations.map((citation) => {
          const openDiff = onOpenDiff && hasDiff(citation.path) ? onOpenDiff : undefined;
          const label = citationLabel(citation);
          const destination = openDiff ? 'Diff' : 'GitHub';
          return (
            <li key={citation.id}>
              <button
                type="button"
                className="citation"
                title={`${label}: ${openDiff ? 'open in Diff' : 'open source'}`}
                aria-label={`${label}: open in ${destination}`}
                onClick={() => (openDiff ?? onSource)(citation)}
                onPointerEnter={() => highlightPath(citation.path)}
                onPointerLeave={() => highlightPath(undefined)}
                onFocus={() => highlightPath(citation.path)}
                onBlur={() => highlightPath(undefined)}
              >
                <span className="citation-id">[{citation.id}]</span>
                <span className="citation-name">{baseName(citation.path)}:{citation.startLine}</span>
                <span className="citation-target">{destination}{!openDiff && ' ↗'}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function AnswerSkeleton() {
  return (
    <div className="chat-skeleton" aria-hidden="true">
      <span />
      <span />
      <span />
    </div>
  );
}

function Assistant({ message, onOpenDiff, onSource, hasDiff, onRetry, busy }: { message: ThreadMessage; onOpenDiff?: (citation: Citation) => void; onSource: (citation: Citation) => void; hasDiff: (path: string) => boolean; onRetry?: () => void; busy: boolean }) {
  const streaming = message.status === 'streaming';
  const citations = message.citations ?? [];
  const cited = useMemo(() => {
    const ids = new Set([...message.text.matchAll(/\[(\d{1,3})\]/g)].map((match) => Number(match[1])));
    const used = citations.filter((citation) => ids.has(citation.id));
    return used.length || message.mode === 'model' ? used : citations.slice(0, 6);
  }, [message.text, message.mode, citations]);
  const byId = (id: number) => citations.find((citation) => citation.id === id);
  const tools = message.tools ?? [];
  return (
    <div className="chat-answer" data-status={message.status}>
      {tools.length > 0 && (
        <details className="chat-steps" open={streaming}>
          <summary>
            <Wrench size={12} aria-hidden="true" />
            {streaming ? tools.at(-1)!.label : `Used ${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`}
          </summary>
          <ul>
            {tools.map((tool, at) => (
              <li key={`${tool.id}${at}`}>{tool.label}</li>
            ))}
          </ul>
        </details>
      )}
      {message.notice && <p className="chat-notice" role="status">{message.notice}</p>}
      {message.text ? (
        <Markdown
          source={message.text}
          citeable={(id) => !!byId(id)}
          onCite={(id) => {
            const citation = byId(id);
            if (citation) onSource(citation);
          }}
        />
      ) : streaming && !tools.length ? (
        <AnswerSkeleton />
      ) : null}
      {streaming && (
        <p role="status" className="chat-thinking">
          <span className="typing" aria-hidden="true"><span /><span /><span /></span>
          {message.text ? 'Writing…' : 'Thinking…'}
        </p>
      )}
      {!streaming && <CitationChips citations={cited} onOpenDiff={onOpenDiff} onSource={onSource} hasDiff={hasDiff} />}
      {message.status === 'done' && message.mode === 'model' && !cited.length && (
        <p className="chat-notice" role="status">The answer did not cite a source.</p>
      )}
      {onRetry && message.status === 'done' && message.mode === 'evidence' && message.notice?.includes('unavailable') && (
        <div className="chat-error"><button type="button" disabled={busy} onClick={onRetry}>Retry answer</button></div>
      )}
      {message.status === 'error' || message.status === 'stopped' ? (
        <div className="chat-error" role={message.status === 'error' ? 'alert' : 'status'}>
          <p>{message.status === 'stopped' ? 'Stopped.' : (message.error ?? 'The question could not be answered.')}</p>
          {onRetry && <button type="button" disabled={busy} onClick={onRetry}>Retry</button>}
        </div>
      ) : null}
      {!streaming && (message.unverified?.length ?? 0) > 0 && message.unverified!.some((note) => !message.text.includes(note)) && (
        <details className="chat-unverified">
          <summary>Not verified</summary>
          <ul>
            {message.unverified!.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

export interface ChatHandle {
  focusSelection(): void;
}

interface ChatPanelProps {
  repository?: RepositorySummary;
  merge?: number;
  mergeNotice?: string;
  path?: string;
  hasDiff: (path: string) => boolean;
  onOpenCitation: (citation: Citation) => void;
}

export function ChatPanel({ ref, ...props }: ChatPanelProps & { ref?: Ref<ChatHandle> }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [repoScope, setRepoScope] = useState(false);
  const merge = repoScope ? undefined : props.merge;
  useImperativeHandle(ref, () => ({
    focusSelection() {
      setRepoScope(false);
      requestAnimationFrame(() => input.current?.focus());
    },
  }), []);
  return (
    <ChatConversation
      key={`${props.repository?.id}:${props.repository?.accessScope??''}:${merge}`}
      {...props}
      input={input}
      merge={merge}
      path={repoScope && props.merge ? undefined : props.path}
      mergeNotice={merge ? props.mergeNotice : undefined}
      openMerge={props.merge}
      onScopeChange={setRepoScope}
    />
  );
}

function ChatConversation({ repository, merge, mergeNotice, path, hasDiff, onOpenCitation, openMerge, onScopeChange, input }: ChatPanelProps & {
  input: RefObject<HTMLTextAreaElement | null>;
  openMerge?: number;
  onScopeChange: (repositoryWide: boolean) => void;
}) {
  const key = repository ? threadKey(repository.accessScope?`${repository.id.toLowerCase()}:scope:${repository.accessScope}`:repository.id, merge) : undefined;
  const [messages, setMessages] = useState<ThreadMessage[]>(() => key&&repository&&repositoryAccessCurrent(repository) ? loadThread(threadStorage(repository), key) : []);
  const [draft, setDraft] = useState('');
  const [waiting, setWaiting] = useState<IndexingState>();
  const latest = useRef(messages);
  latest.current = messages;
  const running = useRef<AbortController | undefined>(undefined);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const sending = messages.some((message) => message.status === 'streaming');

  const commit = (next: ThreadMessage[]) => {
    latest.current = next;
    setMessages(next);
  };
  useEffect(() => {
    if (key && repository && repositoryAccessCurrent(repository) && !sending) saveThread(threadStorage(repository), key, messages);
  }, [key, messages, sending]);
  // Leaving the thread cancels a running answer and keeps what arrived so far.
  useEffect(
    () => () => {
      running.current?.abort();
      if (key && repository && repositoryAccessCurrent(repository)) saveThread(threadStorage(repository), key, latest.current.map((message) => (message.status === 'streaming' ? { ...message, status: 'stopped' as const } : message)));
    },
    [key],
  );
  useEffect(() => {
    const element = scroller.current;
    if (element && stick.current) element.scrollTo({ top: element.scrollHeight });
  }, [messages, waiting]);

  const patch = (id: string, change: (message: ThreadMessage) => ThreadMessage) => commit(latest.current.map((message) => (message.id === id ? change(message) : message)));

  const ask = (question: string, replaceFrom?: number) => {
    if (!repository || !repositoryAccessCurrent(repository) || !key || mergeNotice) return;
    const before = replaceFrom === undefined ? latest.current : latest.current.slice(0, replaceFrom);
    const answer: ThreadMessage = { id: newId(), role: 'assistant', text: '', status: 'streaming' };
    const user: ThreadMessage = { id: newId(), role: 'user', text: question, status: 'done' };
    commit([...before, user, answer]);
    stick.current = true;
    const controller = new AbortController();
    running.current = controller;
    const scope = { ...(merge ? { merge } : {}), ...(path ? { path } : {}) };
    const history = historyFor(before);
    const attempt = (waits: number) => {
      streamChat(repository, { question, messages: history, scope }, (event) => patch(answer.id, (message) => applyEvent(message, event)), controller.signal)
        .then((state) => {
          if (controller.signal.aborted) return;
          if (!state) return;
          setWaiting(state);
          setTimeout(() => !controller.signal.aborted && (setWaiting(undefined), attempt(waits + 1)), backoffDelay(waits));
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          patch(answer.id, (message) => ({ ...message, status: 'error', error: errorMessage(error) ?? 'The question could not be answered.' }));
        });
    };
    attempt(0);
  };

  const stop = () => {
    running.current?.abort();
    commit(latest.current.map((message) => (message.status === 'streaming' ? { ...message, status: 'stopped' } : message)));
    setWaiting(undefined);
  };
  const retry = (at: number) => {
    if (at !== latest.current.length - 1) return;
    const question = latest.current[at - 1];
    if (question?.role === 'user') ask(question.text, at - 1);
  };
  const clear = () => {
    running.current?.abort();
    setWaiting(undefined);
    commit([]);
    if (key) saveThread(threadStorage(repository), key, []);
    input.current?.focus();
  };
  const readyToSend = canSend(!!repository && !mergeNotice, draft, sending);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!readyToSend) return;
    ask(draft.trim());
    setDraft('');
  };

  const starters = merge
    ? [`What changed in PR #${merge} and what depends on it?`, `Which tests cover the code PR #${merge} changes?`]
    : ['How is this repository organized?', 'Where is the main entry point?'];

  const openSource = (citation: Citation) => {
    if (repository && repositoryAccessCurrent(repository)) window.open(citationSourceUrl(repository.id, citation), '_blank', 'noopener,noreferrer');
  };

  return (
    <div className="chat-panel notebook-chat">
      <div className="chat-scope">
        <div className="chat-scope-tools">
          {openMerge ? (
            <label className="chat-scope-picker">
              <select className="chat-scope-select" aria-label="Chat scope" value={merge ? 'merge' : 'repository'} onChange={(event) => onScopeChange(event.target.value === 'repository')}>
                <option value="merge">PR #{openMerge}</option>
                <option value="repository">Repository</option>
              </select>
              <ChevronDown size={12} aria-hidden="true" />
            </label>
          ) : <span className="chat-scope-name">Repository</span>}
          <button type="button" className="chat-new" onClick={clear} disabled={!messages.length} title="Start a new conversation in this scope">
            <Plus size={13} aria-hidden="true" />New chat
          </button>
        </div>
        <p className="chat-repo-context" title={repository?.id}>{repository ? repository.id : 'No repository'}</p>
        {path && <p className="chat-file-context" title={path}>Focus: {path}</p>}
      </div>
      <div
        className="chat-scroll"
        ref={scroller}
        onScroll={(event) => {
          const element = event.currentTarget;
          stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
        }}
      >
        {!messages.length && (
          <div className="chat-welcome">
            <h3>{merge ? 'Ask about this change' : 'Ask about this repository'}</h3>
            <p>{merge ? `Questions use PR #${merge} as their context. Follow the citations to check the code.` : 'Ask how the repository works and follow the citations to source.'}</p>
            <ul className="chat-starters">
              {starters.map((text) => (
                <li key={text}>
                  <button type="button" disabled={!repository || !!mergeNotice || sending} onClick={() => ask(text)}>
                    <span>{text}</span><ArrowRight size={14} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <ol className="chat-turns" aria-label="Conversation" aria-live="polite">
          {messages.map((message, at) => (
            <li key={message.id} className={`chat-turn chat-${message.role}`}>
              {message.role === 'user' ? (
                <p className="chat-question">{message.text}</p>
              ) : (
                <Assistant message={message} onOpenDiff={merge ? onOpenCitation : undefined} onSource={openSource} hasDiff={hasDiff} onRetry={at === messages.length - 1 ? () => retry(at) : undefined} busy={sending} />
              )}
            </li>
          ))}
        </ol>
        {waiting && <IndexingNotice title="Indexing this merge" state={waiting} />}
      </div>
      <form className="chat-composer" onSubmit={submit}>
        <label className="sr-only" htmlFor="chat-input">
          Ask about {merge ? `PR #${merge}` : 'this repository'}
        </label>
        <div className="chat-input-row">
          <textarea
            id="chat-input"
            ref={input}
            rows={2}
            disabled={!repository}
            aria-describedby="chat-hint"
            value={draft}
            maxLength={1000}
            placeholder={merge ? `Ask about PR #${merge}…` : 'Ask a question about the code'}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (submitsOnKey(event.key, event.shiftKey, event.nativeEvent.isComposing)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          {sending ? (
            <button type="button" className="send-button stop-button" aria-label="Stop" title="Stop answer" onClick={stop}>
              <Square size={14} aria-hidden="true" />
            </button>
          ) : (
            <button type="submit" className="send-button" aria-label="Ask" title="Send question (Enter)" disabled={!readyToSend}>
              <ArrowUp size={17} aria-hidden="true" />
            </button>
          )}
        </div>
        <p id="chat-hint" className="chat-note">
          {mergeNotice ?? 'Enter sends. Shift+Enter adds a line.'}
        </p>
      </form>
    </div>
  );
}
