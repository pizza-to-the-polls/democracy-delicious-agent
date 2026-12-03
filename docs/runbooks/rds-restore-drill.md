# Runbook — RDS Backup/Restore Drill (issue #35)

> **NEVER restore to the production DB instance.** Every step below
> restores to a **new, temporary instance** whose identifier contains
> `-restore-test-`. Before every command, read the
> `--db-instance-identifier` value back and confirm it is NOT the
> production identifier.

**Goal:** prove that automated snapshots actually restore — a backup that
has never been restored is a hope, not a backup. Verify the schema and row
counts on the restored copy, record timings, then tear the copy down.

**Target:** the cloud-dispatch RDS Postgres 16 instance
(db.t4g.small, 20GB gp3, 7-day automated snapshots — see
`infra/lib/infra-stack.ts`). The drill restores a **copy**; the
production instance is never touched.

## Prerequisites

- AWS CLI configured for the dispatch account, `psql` and `jq` installed.
- IAM permissions for `rds:DescribeDBSnapshots`, `rds:RestoreDBInstanceToPointInTime`
  (or `RestoreDBInstanceFromDBSnapshot`), `rds:DescribeDBInstances`,
  `rds:DeleteDBInstance`.
- Network reachability to the restored instance (it lands in the private
  isolated subnets — use the ops bastion or a temporary allowed SG).
- The production instance identifier, discovered up front:

  ```bash
  aws rds describe-db-instances --region us-west-2 \
    --query 'DBInstances[].DBInstanceIdentifier' --output text
  # production instance: the one matching cloud-dispatch (record it, do not reuse it below)
  ```

## Procedure

### 1. Find the latest automated snapshot

```bash
aws rds describe-db-snapshots --region us-west-2 \
  --snapshot-type automated \
  --query 'max_by(DBSnapshots, &SnapshotCreateTime).DBSnapshotIdentifier' \
  --output text
```

Record the identifier and `SnapshotCreateTime` — restore time is measured
from here.

### 2. Restore to a temporary instance

```bash
RESTORE_ID="cloud-dispatch-restore-test-$(date -u +%Y%m%d)"
echo "restoring to: $RESTORE_ID"   # MUST contain -restore-test-

aws rds restore-db-instance-from-db-snapshot --region us-west-2 \
  --db-instance-identifier "$RESTORE_ID" \
  --db-snapshot-identifier "<SNAPSHOT_ID_FROM_STEP_1>" \
  --db-instance-class db.t4g.small \
  --no-multi-az
```

`date -u +%Y%m%d` in the name prevents collisions with previous drills.

### 3. Poll until available, timing the restore

```bash
time aws rds describe-db-instances --region us-west-2 \
  --db-instance-identifier "$RESTORE_ID" \
  --query 'DBInstances[0].DBInstanceStatus' --output text \
  --watch   # or poll in a loop until "available"
```

Expected: **~5–15 minutes** for a 20GB gp3 instance (RDS restore speed is
dominated by instance provisioning, not data volume at this size).

Record: snapshot time, restore start, time-to-`available`.

### 4. Verify schema

Connect (via the bastion or temporary SG rule) with the master credentials
from Secrets Manager (the CDK-managed master secret — read it at runtime,
never paste it into the shell history):

```bash
psql "$RESTORE_URL" -c '\dt'                    # tables present
psql "$RESTORE_URL" -c '\d dispatches'          # state-machine table shape
```

The dispatches table must carry the state machine columns and the index
backing the live-row dedupe check.

### 5. Verify row counts against production

```bash
psql "$RESTORE_URL" -tAc \
  'select count(*), state from dispatches group by state order by state;'
```

Compare with the production instance over the bastion (read-only `count`
queries only). Counts must match the snapshot-time state, not "now" —
rows written after the snapshot legitimately do not exist in the copy.

### 6. Tear down the copy

```bash
aws rds delete-db-instance --region us-west-2 \
  --db-instance-identifier "$RESTORE_ID" \
  --skip-final-snapshot --delete-automated-backups
```

`--skip-final-snapshot` is safe here: the source snapshot still exists.
Confirm deletion is underway, then confirm with
`aws rds describe-db-instances` that only production remains.

## Record (keep in the drill log / PR)

| Measurement | Value |
| --- | --- |
| Snapshot used + created at | |
| Restore requested → `available` | expected 5–15 min |
| Schema verified (`\dt`, `\d dispatches`) | pass/fail |
| Row counts match snapshot-time state | pass/fail |
| Temp instance deleted | timestamp |

## If the restore fails

- `DBSnapshotNotFound` — the automated snapshot expired (7-day retention);
  use the newest one.
- Stuck in `creating` far beyond 15 min — check RDS events
  (`aws rds describe-events --source-type db-instance`).
- Restored instance unreachable — it is in the private isolated subnets by
  design; connect via the bastion SG rather than widening the restored
  instance's SG.
