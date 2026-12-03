/**
 * Dispatch persistence (issue #34, data plane #49).
 *
 * `DispatchStore` is the port the dispatcher programs against; the Postgres
 * adapter lands with #49's data plane (the table DDL below is that schema,
 * kept in one place so the adapter and migrations cannot drift). Until the
 * driver ships, the dispatcher runs on `InMemoryDispatchStore` — and
 * configuring a postgresUrl fails closed rather than silently losing state.
 *
 * All state writes funnel through `updateState`, which validates every
 * transition with the state machine module — a `running` row blocks
 * re-enqueue (see `findActive`), terminal rows can never resurrect.
 */

import {
  ACTIVE_STATES,
  BACKLOG_STATES,
  canTransition,
  IllegalTransitionError,
  type DispatchState,
} from "./state-machine.js";

export interface DispatchRecord {
  /** Monotonic row id (SERIAL in Postgres). */
  id: number;
  repository: string;
  issueNumber: number;
  state: DispatchState;
  /** BullMQ job id once enqueued. */
  jobId: string | null;
  /** ECS task id/ARN once a worker is launched (placeholder #48). */
  ecsTaskId: string | null;
  /** Human-readable failure reason when state === 'failed'/'cancelled'. */
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DispatchStore {
  /**
   * Insert a new 'discovered' row for the issue. Throws
   * DuplicateDispatchError if an active (non-terminal) row already exists —
   * that is the re-enqueue block.
   */
  create(repository: string, issueNumber: number): Promise<DispatchRecord>;
  /**
   * The most recent active (discovered/pending/running) row for the issue,
   * or null if the issue has no live dispatch.
   */
  findActive(repository: string, issueNumber: number): Promise<DispatchRecord | null>;
  /** State-machine-validated transition. Throws IllegalTransitionError. */
  updateState(
    repository: string,
    issueNumber: number,
    state: DispatchState,
    errorMessage?: string,
  ): Promise<DispatchRecord>;
  updateJobId(repository: string, issueNumber: number, jobId: string): Promise<void>;
  updateEcsTask(repository: string, issueNumber: number, taskId: string): Promise<void>;
  /** Count of rows not yet launched (discovered + pending). */
  getBacklog(): Promise<number>;
  /** Most recently touched rows, newest first — read-model feed. */
  listRecent(limit: number): Promise<DispatchRecord[]>;
}

/** A live dispatch row already exists for this issue. */
export class DuplicateDispatchError extends Error {
  constructor(
    public readonly repository: string,
    public readonly issueNumber: number,
  ) {
    super(
      `Dispatch already active for ${repository}#${issueNumber} — not re-enqueueing.`,
    );
    this.name = "DuplicateDispatchError";
  }
}

/** No dispatch row exists for this issue. */
export class UnknownDispatchError extends Error {
  constructor(repository: string, issueNumber: number) {
    super(`No dispatch record for ${repository}#${issueNumber}`);
    this.name = "UnknownDispatchError";
  }
}

/**
 * The `dispatches` table for the #49 Postgres data plane. Kept as a constant
 * so the eventual adapter and any migration tooling share one definition.
 */
export const DISPATCHES_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dispatches (
  id SERIAL PRIMARY KEY,
  repository TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'discovered',
  job_id TEXT,
  ecs_task_id TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_dispatches_active
  ON dispatches (repository, issue_number, state)
  WHERE state IN ('discovered', 'pending', 'running');`;

function recordKey(repository: string, issueNumber: number): string {
  return `${repository}#${issueNumber}`;
}

/** Test/local adapter — the same contract the Postgres adapter will honor. */
export class InMemoryDispatchStore implements DispatchStore {
  private nextId = 1;
  /** All rows, append-only history per issue. */
  private readonly history = new Map<string, DispatchRecord[]>();

  private latest(repository: string, issueNumber: number): DispatchRecord | null {
    const rows = this.history.get(recordKey(repository, issueNumber));
    return rows && rows.length > 0 ? rows[rows.length - 1]! : null;
  }

  async create(repository: string, issueNumber: number): Promise<DispatchRecord> {
    if (await this.findActive(repository, issueNumber)) {
      throw new DuplicateDispatchError(repository, issueNumber);
    }
    const now = new Date().toISOString();
    const record: DispatchRecord = {
      id: this.nextId++,
      repository,
      issueNumber,
      state: "discovered",
      jobId: null,
      ecsTaskId: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    };
    const rows = this.history.get(recordKey(repository, issueNumber)) ?? [];
    rows.push(record);
    this.history.set(recordKey(repository, issueNumber), rows);
    return { ...record };
  }

  async findActive(
    repository: string,
    issueNumber: number,
  ): Promise<DispatchRecord | null> {
    const latest = this.latest(repository, issueNumber);
    if (!latest || !ACTIVE_STATES.includes(latest.state)) return null;
    return { ...latest };
  }

  async updateState(
    repository: string,
    issueNumber: number,
    state: DispatchState,
    errorMessage?: string,
  ): Promise<DispatchRecord> {
    const latest = this.latest(repository, issueNumber);
    if (!latest) throw new UnknownDispatchError(repository, issueNumber);
    if (!canTransition(latest.state, state)) {
      throw new IllegalTransitionError(latest.state, state);
    }
    latest.state = state;
    latest.errorMessage = errorMessage ?? null;
    latest.updatedAt = new Date().toISOString();
    return { ...latest };
  }

  async updateJobId(
    repository: string,
    issueNumber: number,
    jobId: string,
  ): Promise<void> {
    const latest = this.latest(repository, issueNumber);
    if (!latest) throw new UnknownDispatchError(repository, issueNumber);
    latest.jobId = jobId;
    latest.updatedAt = new Date().toISOString();
  }

  async updateEcsTask(
    repository: string,
    issueNumber: number,
    taskId: string,
  ): Promise<void> {
    const latest = this.latest(repository, issueNumber);
    if (!latest) throw new UnknownDispatchError(repository, issueNumber);
    latest.ecsTaskId = taskId;
    latest.updatedAt = new Date().toISOString();
  }

  async getBacklog(): Promise<number> {
    let backlog = 0;
    for (const rows of this.history.values()) {
      const latest = rows[rows.length - 1];
      if (latest && BACKLOG_STATES.includes(latest.state)) backlog++;
    }
    return backlog;
  }

  async listRecent(limit: number): Promise<DispatchRecord[]> {
    // All rows across history — a re-dispatched issue owns one row per
    // cycle (terminal rows never block re-dispatch; the GitHub edge
    // decides), so the feed must show cycle history, not just the latest
    // row per issue.
    const all: DispatchRecord[] = [];
    for (const rows of this.history.values()) {
      all.push(...rows);
    }
    return all
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id)
      .slice(0, limit)
      .map((record) => ({ ...record }));
  }
}
