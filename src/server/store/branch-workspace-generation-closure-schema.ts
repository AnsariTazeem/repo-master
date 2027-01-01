/**
 * Sealed closure facts only; no runtime writer or serving authority.
 * A closure establishes a per-workspace write frontier, not completeness,
 * current eligibility, serving authority, or a publication pointer.
 */
export const branchWorkspaceClosureMigration = `
  CREATE TABLE branch_workspace_generation_closures (
    workspace_id INTEGER NOT NULL CHECK(workspace_id BETWEEN 1 AND 9007199254740991),
    generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY(workspace_id,generation),
    FOREIGN KEY(workspace_id,generation) REFERENCES branch_workspace_generations(workspace_id,generation) ON DELETE RESTRICT
  ) STRICT, WITHOUT ROWID;

  CREATE TRIGGER branch_workspace_generation_closure_insert BEFORE INSERT ON branch_workspace_generation_closures
    WHEN NOT EXISTS(SELECT 1 FROM branch_workspace_generations g
      JOIN branch_workspaces w ON w.id=g.workspace_id
      JOIN branch_workspace_origins o ON o.id=w.origin_id
      WHERE g.workspace_id=NEW.workspace_id AND g.generation=NEW.generation
        AND w.retired=0 AND o.retired=0)
      OR EXISTS(SELECT 1 FROM branch_workspace_generation_closures c
        WHERE c.workspace_id=NEW.workspace_id AND c.generation>=NEW.generation)
    BEGIN SELECT RAISE(ABORT,'Branch workspace closure is unavailable or retained'); END;
  CREATE TRIGGER branch_workspace_generation_closure_immutable BEFORE UPDATE ON branch_workspace_generation_closures
    BEGIN SELECT RAISE(ABORT,'Branch workspace closure is immutable'); END;
  CREATE TRIGGER branch_workspace_generation_closure_keep BEFORE DELETE ON branch_workspace_generation_closures
    BEGIN SELECT RAISE(ABORT,'Branch workspace closure is retained'); END;

  CREATE TRIGGER branch_workspace_generation_closed_high BEFORE INSERT ON branch_workspace_generations
    WHEN EXISTS(SELECT 1 FROM branch_workspace_generation_closures c
      WHERE c.workspace_id=NEW.workspace_id AND c.generation>=NEW.generation)
    BEGIN SELECT RAISE(ABORT,'Branch workspace generation is at or below the closure frontier'); END;
  CREATE TRIGGER branch_workspace_pr_closed_high BEFORE INSERT ON branch_workspace_pull_requests
    WHEN EXISTS(SELECT 1 FROM branch_workspace_generation_closures c
      WHERE c.workspace_id=NEW.workspace_id AND c.generation>=NEW.generation)
    BEGIN SELECT RAISE(ABORT,'Branch workspace pull request is at or below the closure frontier'); END;
`;
