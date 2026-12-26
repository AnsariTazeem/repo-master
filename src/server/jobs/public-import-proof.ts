import { GithubError, type GithubClient } from '../repositories/index.ts';
import type { Store } from '../store/index.ts';

type Address = { owner: string; name: string };
type Binding = NonNullable<ReturnType<Store['importIdentity']>>;
const missing = () => new GithubError('The original public repository is no longer available at this address.', 404, false);
const unproven = () => new GithubError('The identity of this public repository could not be verified. Try again later.', 503, true);

/** A fresh public observation; an unknown response never becomes an identity or revokes good evidence. */
export async function publicImportProof(
  store: Store, github: GithubClient | undefined, ref: Address, prior?: Binding,
) {
  if (prior?.blocked) throw missing();
  if (!github) throw unproven();
  const block = (): never => {
    if (prior) store.blockImportIdentity(prior.repositoryId, prior.artifactKey);
    throw missing();
  };
  let value;
  try {
    value = await github.repository(ref.owner, ref.name);
  } catch (error) {
    if (error instanceof GithubError && error.status === 404) block();
    throw error;
  }
  if (!Number.isSafeInteger(value.upstreamId) || value.upstreamId! <= 0) throw unproven();
  if (value.owner.toLowerCase() !== ref.owner.toLowerCase() || value.name.toLowerCase() !== ref.name.toLowerCase()
      || (prior && prior.upstreamId !== value.upstreamId)) block();
  if (prior) {
    const actual = store.importIdentity(ref.owner, ref.name);
    if (!actual || actual.blocked || actual.artifactKey !== prior.artifactKey || actual.upstreamId !== prior.upstreamId) throw missing();
  }
  return { ...value, upstreamId: value.upstreamId! };
}
