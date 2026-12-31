import { AppError } from '../../errors.ts';
import { commitPattern } from '../../git/index.ts';
import { isUsable } from '../../merges/index.ts';
import type { RepositoryRecord } from '../../repositories/index.ts';

/** Checks the pins recorded in an already authorized repository snapshot.
 * A resident Git object alone does not authorize a revision. */
export function assertCataloguedRevision(repository: RepositoryRecord, revision: string): void {
  if (!commitPattern.test(revision)) throw new AppError('invalid', 'The revision must be a full lowercase commit ID');
  if (repository.headRevision === revision || repository.merges.some(
    (merge) => isUsable(merge) && (merge.before === revision || merge.landed === revision),
  )) return;
  throw new AppError('not-found', 'Unknown revision');
}
