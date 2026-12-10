/** Which repositories each anonymous visitor has added. Imported data stays shared; only membership is per visitor. */
export interface VisitorCollections {
  /** `owner/name` of every repository in the visitor's collection. */
  members(visitorId: string): Set<string>;
  /** Adds an imported repository to the visitor's collection, storing the visitor on first use; false when the repository is unknown. */
  add(visitorId: string, owner: string, name: string): boolean;
  /** Removes the repository from this visitor's collection only; false when it was not there. */
  remove(visitorId: string, owner: string, name: string): boolean;
  /** Deletes stored visitors with an empty collection that were last active at least `maxAgeMs` ago; returns how many. */
  pruneVisitors(now: number, maxAgeMs: number): number;
}
