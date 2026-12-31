/**
 * Additive, sealed branch-workspace identity and revision facts only.
 * There is deliberately no activation, grant, job, publication, checkout,
 * cache adapter, or fallback to legacy repository authority in this schema.
 */
// Same literal ref suffix shape as the public repository validator for
// well-formed SQLite TEXT. Future writers must also validate the original
// JavaScript string before binding, including unpaired surrogate rejection.
const literalBranchCheck = (column: 'branch' | 'base_branch') => `
      length(CAST(${column} AS BLOB))>=1 AND instr(${column},char(0))=0
      AND ${column} NOT GLOB ('*['||char(1)||'-'||char(32)||char(127)||']*')
      AND instr(${column},'~')=0 AND instr(${column},'^')=0
      AND instr(${column},':')=0 AND instr(${column},'?')=0
      AND instr(${column},'*')=0 AND instr(${column},'[')=0
      AND instr(${column},char(92))=0
      AND instr(${column},'..')=0 AND instr(${column},'@{')=0
      AND substr(${column},-1) COLLATE BINARY NOT IN ('.','/')
      AND substr(${column},1,1) COLLATE BINARY NOT IN ('.','/')
      AND instr(${column},'//')=0 AND instr(${column},'/.')=0
      AND substr(${column},-5) COLLATE BINARY<>'.lock' AND instr(${column},'.lock/')=0
`;

export const branchWorkspaceCoreMigration = `
  CREATE TABLE branch_workspace_control (
    id INTEGER PRIMARY KEY CHECK(id=1),
    epoch INTEGER NOT NULL CHECK(epoch BETWEEN 1 AND 9007199254740991),
    phase TEXT NOT NULL CHECK(phase COLLATE BINARY='sealed')
  ) STRICT;
  INSERT INTO branch_workspace_control(id,epoch,phase) VALUES(1,1,'sealed');

  CREATE TABLE branch_workspace_origins (
    id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND 9007199254740991),
    upstream_id INTEGER NOT NULL CHECK(upstream_id BETWEEN 1 AND 9007199254740991),
    owner TEXT NOT NULL COLLATE NOCASE CHECK(
      length(owner) BETWEEN 1 AND 39 AND length(CAST(owner AS BLOB))=length(owner)
      AND instr(owner,char(0))=0 AND owner GLOB '[A-Za-z0-9]*'
      AND owner NOT GLOB '*[^A-Za-z0-9-]*'
    ),
    name TEXT NOT NULL COLLATE NOCASE CHECK(
      length(name) BETWEEN 1 AND 100 AND length(CAST(name AS BLOB))=length(name)
      AND instr(name,char(0))=0 AND name NOT GLOB '*[^A-Za-z0-9._-]*'
      AND name COLLATE BINARY NOT IN ('.','..') AND substr(name,-4) COLLATE BINARY<>'.git'
    ),
    retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0,1)),
    UNIQUE(id,upstream_id)
  ) STRICT;
  CREATE UNIQUE INDEX branch_workspace_origin_address
    ON branch_workspace_origins(owner,name) WHERE retired=0;
  CREATE UNIQUE INDEX branch_workspace_origin_upstream
    ON branch_workspace_origins(upstream_id) WHERE retired=0;

  -- This prefixed logical identity is a distinct family from legacy bare
  -- artifact UUIDs. No legacy data key or checkout-path adapter consumes it.
  CREATE TABLE branch_workspaces (
    id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND 9007199254740991),
    origin_id INTEGER NOT NULL CHECK(origin_id BETWEEN 1 AND 9007199254740991)
      REFERENCES branch_workspace_origins(id) ON DELETE RESTRICT,
    branch TEXT NOT NULL COLLATE BINARY CHECK(
      ${literalBranchCheck('branch')}
    ),
    artifact_key TEXT NOT NULL COLLATE BINARY UNIQUE CHECK(
      length(artifact_key)=53 AND length(CAST(artifact_key AS BLOB))=53
      AND instr(artifact_key,char(0))=0 AND substr(artifact_key,1,17) COLLATE BINARY='branch-workspace:'
      AND substr(artifact_key,18) GLOB '????????-????-4???-[89ab]???-????????????'
      AND substr(artifact_key,18) NOT GLOB '*[^0-9a-f-]*'
      AND length(replace(substr(artifact_key,18),'-',''))=32
    ),
    fence INTEGER NOT NULL DEFAULT 1 CHECK(fence BETWEEN 1 AND 9007199254740991),
    retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0,1)),
    UNIQUE(id,origin_id,branch)
  ) STRICT;
  CREATE UNIQUE INDEX branch_workspace_active_branch
    ON branch_workspaces(origin_id,branch) WHERE retired=0;

  CREATE TABLE branch_workspace_generations (
    workspace_id INTEGER NOT NULL CHECK(workspace_id BETWEEN 1 AND 9007199254740991)
      REFERENCES branch_workspaces(id) ON DELETE RESTRICT,
    generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
    head_oid TEXT NOT NULL COLLATE BINARY CHECK(
      length(head_oid) IN (40,64) AND length(CAST(head_oid AS BLOB))=length(head_oid)
      AND instr(head_oid,char(0))=0 AND head_oid NOT GLOB '*[^0-9a-f]*'
    ),
    PRIMARY KEY(workspace_id,generation)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE branch_workspace_pull_requests (
    workspace_id INTEGER NOT NULL CHECK(workspace_id BETWEEN 1 AND 9007199254740991),
    generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
    number INTEGER NOT NULL CHECK(number BETWEEN 1 AND 9007199254740991),
    origin_id INTEGER NOT NULL CHECK(origin_id BETWEEN 1 AND 9007199254740991),
    upstream_id INTEGER NOT NULL CHECK(upstream_id BETWEEN 1 AND 9007199254740991),
    base_branch TEXT NOT NULL COLLATE BINARY CHECK(
      ${literalBranchCheck('base_branch')}
    ),
    before_oid TEXT NOT NULL COLLATE BINARY CHECK(
      length(before_oid) IN (40,64) AND length(CAST(before_oid AS BLOB))=length(before_oid)
      AND instr(before_oid,char(0))=0 AND before_oid NOT GLOB '*[^0-9a-f]*'
    ),
    landed_oid TEXT NOT NULL COLLATE BINARY CHECK(
      length(landed_oid) IN (40,64) AND length(CAST(landed_oid AS BLOB))=length(landed_oid)
      AND instr(landed_oid,char(0))=0 AND landed_oid NOT GLOB '*[^0-9a-f]*'
    ),
    CHECK(length(before_oid)=length(landed_oid)),
    PRIMARY KEY(workspace_id,generation,number),
    FOREIGN KEY(workspace_id,generation) REFERENCES branch_workspace_generations(workspace_id,generation),
    FOREIGN KEY(workspace_id,origin_id,base_branch) REFERENCES branch_workspaces(id,origin_id,branch),
    FOREIGN KEY(origin_id,upstream_id) REFERENCES branch_workspace_origins(id,upstream_id)
  ) STRICT, WITHOUT ROWID;

  -- Derived immutable role metadata, not eligibility or a serving permit.
  CREATE VIEW branch_workspace_revision_roles(workspace_id,generation,pr_number,role,oid) AS
    SELECT workspace_id,generation,0,'head',head_oid FROM branch_workspace_generations
    UNION ALL SELECT workspace_id,generation,number,'before',before_oid FROM branch_workspace_pull_requests
    UNION ALL SELECT workspace_id,generation,number,'landed',landed_oid FROM branch_workspace_pull_requests;

  -- SQLite can skip DELETE triggers during REPLACE when recursive_triggers
  -- is OFF. Reject all collisions at INSERT as well as guarding updates
  -- and deletes; never replace a retained identity or revision fact.
  CREATE TRIGGER branch_workspace_control_no_replace BEFORE INSERT ON branch_workspace_control
    WHEN EXISTS(SELECT 1 FROM branch_workspace_control)
    BEGIN SELECT RAISE(ABORT,'Branch workspace control cannot be replaced'); END;
  CREATE TRIGGER branch_workspace_control_sealed BEFORE UPDATE ON branch_workspace_control
    WHEN NEW.id IS NOT OLD.id OR NEW.phase COLLATE BINARY IS NOT OLD.phase COLLATE BINARY
      OR NEW.epoch<=OLD.epoch
    BEGIN SELECT RAISE(ABORT,'Branch workspace control is sealed'); END;
  CREATE TRIGGER branch_workspace_control_keep BEFORE DELETE ON branch_workspace_control
    BEGIN SELECT RAISE(ABORT,'Branch workspace control is retained'); END;

  CREATE TRIGGER branch_workspace_origin_insert BEFORE INSERT ON branch_workspace_origins
    WHEN NEW.retired<>0 OR EXISTS(SELECT 1 FROM branch_workspace_origins o
      WHERE o.id=NEW.id OR (o.retired=0 AND (
        o.upstream_id=NEW.upstream_id OR (o.owner=NEW.owner COLLATE NOCASE AND o.name=NEW.name COLLATE NOCASE)
      )))
    BEGIN SELECT RAISE(ABORT,'Branch workspace origin is unavailable or retained'); END;
  CREATE TRIGGER branch_workspace_origin_immutable BEFORE UPDATE ON branch_workspace_origins
    WHEN OLD.retired=1 OR NEW.id IS NOT OLD.id OR NEW.upstream_id IS NOT OLD.upstream_id
      OR NEW.owner COLLATE BINARY IS NOT OLD.owner COLLATE BINARY
      OR NEW.name COLLATE BINARY IS NOT OLD.name COLLATE BINARY
      OR (NEW.retired=1 AND EXISTS(SELECT 1 FROM branch_workspaces w WHERE w.origin_id=OLD.id AND w.retired=0))
    BEGIN SELECT RAISE(ABORT,'Branch workspace origin identity is immutable or still active'); END;
  CREATE TRIGGER branch_workspace_origin_keep BEFORE DELETE ON branch_workspace_origins
    BEGIN SELECT RAISE(ABORT,'Branch workspace origin is retained'); END;

  CREATE TRIGGER branch_workspace_insert BEFORE INSERT ON branch_workspaces
    WHEN NEW.retired<>0 OR NEW.fence<>1
      OR NOT EXISTS(SELECT 1 FROM branch_workspace_origins o WHERE o.id=NEW.origin_id AND o.retired=0)
      OR EXISTS(SELECT 1 FROM branch_workspaces w WHERE w.id=NEW.id OR w.artifact_key=NEW.artifact_key COLLATE BINARY
        OR (w.retired=0 AND w.origin_id=NEW.origin_id AND w.branch=NEW.branch COLLATE BINARY))
    BEGIN SELECT RAISE(ABORT,'Branch workspace identity is unavailable or retained'); END;
  CREATE TRIGGER branch_workspace_immutable BEFORE UPDATE ON branch_workspaces
    WHEN OLD.retired=1 OR NEW.id IS NOT OLD.id OR NEW.origin_id IS NOT OLD.origin_id
      OR NEW.branch COLLATE BINARY IS NOT OLD.branch COLLATE BINARY
      OR NEW.artifact_key COLLATE BINARY IS NOT OLD.artifact_key COLLATE BINARY
      OR NEW.fence<OLD.fence OR (NEW.retired=1 AND NEW.fence<=OLD.fence)
      OR (NEW.retired=0 AND NEW.fence=9007199254740991)
    BEGIN SELECT RAISE(ABORT,'Branch workspace identity or retirement fence is immutable'); END;
  CREATE TRIGGER branch_workspace_keep BEFORE DELETE ON branch_workspaces
    BEGIN SELECT RAISE(ABORT,'Branch workspace is retained'); END;

  CREATE TRIGGER branch_workspace_generation_insert BEFORE INSERT ON branch_workspace_generations
    WHEN NOT EXISTS(SELECT 1 FROM branch_workspaces w JOIN branch_workspace_origins o ON o.id=w.origin_id
      WHERE w.id=NEW.workspace_id AND w.retired=0 AND o.retired=0)
      OR EXISTS(SELECT 1 FROM branch_workspace_generations g
        WHERE g.workspace_id=NEW.workspace_id AND g.generation=NEW.generation)
    BEGIN SELECT RAISE(ABORT,'Branch workspace generation is unavailable or retained'); END;
  CREATE TRIGGER branch_workspace_generation_immutable BEFORE UPDATE ON branch_workspace_generations
    BEGIN SELECT RAISE(ABORT,'Branch workspace generation is immutable'); END;
  CREATE TRIGGER branch_workspace_generation_keep BEFORE DELETE ON branch_workspace_generations
    BEGIN SELECT RAISE(ABORT,'Branch workspace generation is retained'); END;

  CREATE TRIGGER branch_workspace_pr_insert BEFORE INSERT ON branch_workspace_pull_requests
    WHEN NOT EXISTS(SELECT 1 FROM branch_workspace_generations g
      JOIN branch_workspaces w ON w.id=g.workspace_id
      JOIN branch_workspace_origins o ON o.id=w.origin_id
      WHERE g.workspace_id=NEW.workspace_id AND g.generation=NEW.generation
        AND w.retired=0 AND o.retired=0 AND length(g.head_oid)=length(NEW.before_oid)
        AND w.origin_id=NEW.origin_id AND o.upstream_id=NEW.upstream_id
        AND w.branch=NEW.base_branch COLLATE BINARY)
      OR EXISTS(SELECT 1 FROM branch_workspace_pull_requests p
        WHERE p.workspace_id=NEW.workspace_id AND p.generation=NEW.generation AND p.number=NEW.number)
    BEGIN SELECT RAISE(ABORT,'Branch workspace pull request is unavailable or retained'); END;
  CREATE TRIGGER branch_workspace_pr_immutable BEFORE UPDATE ON branch_workspace_pull_requests
    BEGIN SELECT RAISE(ABORT,'Branch workspace pull request is immutable'); END;
  CREATE TRIGGER branch_workspace_pr_keep BEFORE DELETE ON branch_workspace_pull_requests
    BEGIN SELECT RAISE(ABORT,'Branch workspace pull request is retained'); END;

  -- Reserve the new logical family only on new or changed legacy identity
  -- values. Historical raw bytes, ordinary admissions, and v24 enforcement
  -- are not rewritten or scanned by this migration.
  CREATE TRIGGER branch_workspace_legacy_repository_insert BEFORE INSERT ON repositories
    WHEN substr(NEW.artifact_key,1,17) COLLATE BINARY='branch-workspace:'
    BEGIN SELECT RAISE(ABORT,'Branch workspace artifact namespace is reserved'); END;
  CREATE TRIGGER branch_workspace_legacy_repository_update BEFORE UPDATE OF artifact_key ON repositories
    WHEN NEW.artifact_key COLLATE BINARY IS NOT OLD.artifact_key COLLATE BINARY
      AND substr(NEW.artifact_key,1,17) COLLATE BINARY='branch-workspace:'
    BEGIN SELECT RAISE(ABORT,'Branch workspace artifact namespace is reserved'); END;
  CREATE TRIGGER branch_workspace_legacy_saved_insert BEFORE INSERT ON visitor_saved_repository_addresses
    WHEN substr(NEW.artifact_key,1,17) COLLATE BINARY='branch-workspace:'
    BEGIN SELECT RAISE(ABORT,'Branch workspace artifact namespace is reserved'); END;
  CREATE TRIGGER branch_workspace_legacy_saved_update BEFORE UPDATE OF artifact_key ON visitor_saved_repository_addresses
    WHEN NEW.artifact_key COLLATE BINARY IS NOT OLD.artifact_key COLLATE BINARY
      AND substr(NEW.artifact_key,1,17) COLLATE BINARY='branch-workspace:'
    BEGIN SELECT RAISE(ABORT,'Branch workspace artifact namespace is reserved'); END;
`;
