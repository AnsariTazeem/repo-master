// A conversation kept in the browser, one thread per repository and pull request. Browser storage is
// private to the person using it, so each visitor has their own history.
import type { Citation } from '../server/chat/answer.ts';

export interface ToolStep {
  id: string;
  label: string;
}

export interface ThreadMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  tools?: ToolStep[];
  citations?: Citation[];
  notice?: string;
  mode?: 'model' | 'evidence' | 'direct' | 'refused';
  unverified?: string[];
  /** `error` and `stopped` messages can be retried. */
  status?: 'streaming' | 'done' | 'error' | 'stopped';
  error?: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const maxStoredMessages = 60;
const maxHistoryTurns = 12;
const maxHistoryTurnChars = 600;

export const threadKey = (repository: string, merge?: number) => `repo-master:chat:v1:${repository}:${merge ? `pr-${merge}` : 'repository'}`;

const isMessage = (value: unknown): value is ThreadMessage => {
  const entry = value as ThreadMessage | null;
  return !!entry && typeof entry.id === 'string' && (entry.role === 'user' || entry.role === 'assistant') && typeof entry.text === 'string';
};

export function loadThread(storage: StorageLike | undefined, key: string): ThreadMessage[] {
  try {
    const parsed = JSON.parse(storage?.getItem(key) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    // A message that was streaming when the page closed can only be resumed by asking again.
    return parsed.filter(isMessage).map((message) => (message.status === 'streaming' ? { ...message, status: 'stopped' as const } : message));
  } catch {
    return [];
  }
}

export function saveThread(storage: StorageLike | undefined, key: string, messages: ThreadMessage[]) {
  try {
    if (!messages.length) storage?.removeItem(key);
    else storage?.setItem(key, JSON.stringify(messages.slice(-maxStoredMessages)));
  } catch {
    // Full or blocked storage leaves the conversation in memory only.
  }
}

/** The earlier turns sent with a question: the last 12, each capped, never including the question itself. */
export function historyFor(messages: ThreadMessage[]): { role: 'user' | 'assistant'; content: string }[] {
  return messages
    .filter((message) => message.text.trim() && message.status !== 'error')
    .slice(-maxHistoryTurns)
    .map((message) => ({ role: message.role, content: message.text.slice(0, maxHistoryTurnChars) }));
}

/** Applies a stream event to the message being written. */
export function applyEvent(message: ThreadMessage, event: import('./api.ts').ChatStreamEvent): ThreadMessage {
  switch (event.type) {
    case 'tool':
      return { ...message, tools: [...(message.tools ?? []), { id: event.id, label: event.label }] };
    case 'delta':
      return { ...message, text: message.text + event.text };
    case 'citations':
      return { ...message, citations: event.citations };
    case 'notice':
      return { ...message, notice: event.text };
    case 'error':
      return { ...message, status: 'error', error: event.message };
    case 'done':
      return { ...message, status: 'done', mode: event.mode, unverified: event.unverified };
    default:
      return message;
  }
}
