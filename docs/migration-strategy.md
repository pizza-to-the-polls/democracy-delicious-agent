# Migration Strategy — Expand/Contract Discipline

Two systems will share one Postgres schema for years: the legacy
Serverless-era data API and the new cloud-dispatch service. A single
careless migration (a renamed column, a dropped index) takes down the
public report path on Election Day. This document defines the migration
rules enforced by the deploy pipeline (#35) and reviewed on every PR that
touches the schema.

## The rule

**Every migration must be backward-compatible with the previously deployed
code for at least one full deploy.** Concretely, expand/contract:

1. **Expand** — add new schema (table, column, index) alongside the old.
   Never add a `NOT NULL` column without a default; never rename in place
   (add the new name, dual-write, then remove the old).
2. **Dual-write / migrate** — the newly deployed code writes both shapes;
   backfill existing rows.
3. **Contract** — only in a **later, separate deploy**: remove the old
   schema once no running code reads or writes it.

A deploy must never both introduce a replacement and destroy what it
replaces. Phase A and Phase B ship in separate PRs, separately reviewed,
separately deployed.

## Concrete prohibitions

- `ALTER TABLE ... DROP COLUMN` (or `DROP TABLE`) in the same migration
  that adds its replacement.
- Changing a column type in place (`ALTER COLUMN ... TYPE`) — add a new
  column, migrate, drop the old one in a later deploy.
- Renaming a column (`RENAME`) — same: add, dual-write, later drop.
- Adding a uniqueness constraint or `NOT NULL` directly on existing data
  without first backfilling and validating (use
  `CREATE UNIQUE INDEX CONCURRENTLY` + `NOT VALID` → `VALIDATE` patterns).

## How the deploy pipeline enforces this

- The CI pipeline (#35) deploys on merge to main; migrations run as a gate
  before the new application version accepts traffic.
- Until the migration tooling ships (#49/#50 own the `dispatches` DDL in
  `src/dispatcher/store.ts`), enforcement is procedural: **any PR that
  contains a destructive schema change must be labeled as such and
  reviewed against this document.** Destructive (contract) changes never
  ride along with additive (expand) changes in one PR.
- CDK creates the database and never runs migrations — schema ownership
  stays with the application layer.

## Rollback

Because every deploy is backward-compatible with the previous one, the
rollback for a bad migration is: redeploy the previous application version
(it still works against the expanded schema) and repair forward with a new
migration. Old columns are only dropped once no deployed version reads
them, so there is no "un-drop."
