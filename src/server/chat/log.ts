import { randomUUID } from 'node:crypto';
import type { ActionStep, ChatAnswer } from './answer.ts';
import { redactByRules } from './screen.ts';

export interface ChatLog {
  id: string;
  createdAt: string;
  durationMs: number;
  /** Compatibility field. The action trace never keeps the submitted question. */
  question: string;
  /** Repository, pinned revision, and the merge and file when the question was narrowed to them. */
  scope: ChatAnswer['scope'];
  retrieval: ChatAnswer['candidates'];
  ranker: ChatAnswer['ranker'];
  actions: ActionStep[];
  citations: ChatAnswer['citations'];
  unverified: string[];
}

export interface ChatLogAccess { artifactKey: string; membershipEpoch: number }

const maxEntries = 200;

/** Keeps the action logs of the most recent answers in memory. */
export function createChatLogs() {
  const entries = new Map<string, { log: ChatLog; visitorId?: string; access?: ChatLogAccess }>();
  return {
    record(answer: ChatAnswer, durationMs: number, visitorId?: string, access?: ChatLogAccess): ChatLog {
      const { path, ...baseScope } = answer.scope;
      // A requested path is free text until a citation verifies it. Keep real source locators exact.
      const verifiedPath = path && answer.citations.some((citation) => citation.path === path);
      const log: ChatLog = {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        durationMs,
        question: '[question omitted]',
        scope: verifiedPath ? { ...baseScope, path } : baseScope,
        retrieval: answer.candidates,
        ranker: answer.ranker.reason ? { ...answer.ranker, reason: redactByRules(answer.ranker.reason) } : answer.ranker,
        // A tool label may quote a query or other free text. Only the live response needs those details.
        actions: answer.actions.map(({ step, outcome }) => ({ step, outcome: step === 'tool' ? 'Tool call' : redactByRules(outcome) })),
        citations: answer.citations,
        unverified: answer.unverified.map(redactByRules),
      };
      entries.set(log.id, { log, visitorId, access });
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
      return log;
    },
    matchesAccess(id: string, visitorId: string | undefined, scope: ChatLogAccess): boolean {
      const entry = entries.get(id);
      return !!entry && entry.visitorId === visitorId && entry.access?.artifactKey === scope.artifactKey &&
        entry.access.membershipEpoch === scope.membershipEpoch;
    },
    read(id: string, visitorId?: string): ChatLog | undefined {
      const entry = entries.get(id);
      return entry && entry.visitorId === visitorId ? entry.log : undefined;
    },
  };
}
