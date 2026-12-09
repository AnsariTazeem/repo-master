/** Which repositories each anonymous visitor has added. Imported data stays shared; only membership is per visitor. */
export interface VisitorCollections {
  /** True when the server issued this visitor id. */
  isIssued(visitorId: string): boolean;
  /** Records a newly issued visitor id. */
  issue(visitorId: string, now: number): void;
  /** `owner/name` of every repository in the visitor's collection. */
  members(visitorId: string): Set<string>;
  /** Adds an imported repository to the visitor's collection; false when the repository is unknown. */
  add(visitorId: string, owner: string, name: string): boolean;
  /** Removes the repository from this visitor's collection only; false when it was not there. */
  remove(visitorId: string, owner: string, name: string): boolean;
}
