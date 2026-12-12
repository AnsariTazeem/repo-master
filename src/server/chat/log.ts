import { randomUUID } from 'node:crypto';
import type { ActionStep, ChatAnswer } from './answer.ts';

export interface ChatLog {
  id: string;
  createdAt: string;
  durationMs: number;
  question: string;
  /** Repository, pinned revision, and the merge and file when the question was narrowed to them. */
  scope: ChatAnswer['scope'];
  retrieval: ChatAnswer['candidates'];
  ranker: ChatAnswer['ranker'];
  actions: ActionStep[];
  citations: ChatAnswer['citations'];
  unverified: string[];
}

const maxEntries = 200;

/** Keeps the action logs of the most recent answers in memory. */
export function createChatLogs() {
  const entries = new Map<string, { log: ChatLog; visitorId?: string }>();
  return {
    record(answer: ChatAnswer, durationMs: number, visitorId?: string): ChatLog {
      const log: ChatLog = {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        durationMs,
        question: answer.question,
        scope: answer.scope,
        retrieval: answer.candidates,
        ranker: answer.ranker,
        actions: answer.actions,
        citations: answer.citations,
        unverified: answer.unverified,
      };
      entries.set(log.id, { log, visitorId });
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
      return log;
    },
    read(id: string, visitorId?: string): ChatLog | undefined {
      const entry = entries.get(id);
      return entry && entry.visitorId === visitorId ? entry.log : undefined;
    },
  };
}
