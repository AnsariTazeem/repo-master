export interface Candidate {
  id: string;
  text: string;
}

/** Most candidates one ranking call considers. */
export const maxCandidates = 8;

const stopWords = new Set(
  'a an the to is in and it does what which where how when too while from of with for can this that before'.split(' '),
);

export function terms(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .match(/[a-z0-9]+/g) ?? [];
}

/**
 * Orders candidates by BM25 over the question's keywords. Candidates sharing no keyword follow in their
 * original order, so the result always contains every candidate once.
 */
export function baselineOrder(candidates: Candidate[], question: string): string[] {
  const keywords = [...new Set(terms(question).filter((term) => !stopWords.has(term)))];
  const documents = candidates.map((candidate) => terms(candidate.text));
  const average = documents.reduce((sum, document) => sum + document.length, 0) / (documents.length || 1) || 1;
  const frequency = (document: string[], keyword: string) => document.filter((term) => term === keyword).length;
  const scored = candidates.map((candidate, index) => {
    const document = documents[index];
    let score = 0;
    for (const keyword of keywords) {
      const tf = frequency(document, keyword);
      if (!tf) continue;
      const containing = documents.filter((other) => other.includes(keyword)).length;
      const idf = Math.log(1 + (candidates.length - containing + 0.5) / (containing + 0.5));
      score += (idf * tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (document.length / average)));
    }
    return { id: candidate.id, score, index };
  });
  return scored.sort((a, b) => b.score - a.score || a.index - b.index).map(({ id }) => id);
}
