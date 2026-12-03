/**
 * Dispatch state machine (issue #34, architecture-recommendation.md §3.9).
 *
 * Every `dispatches` row moves through exactly these states, and only via
 * the transitions declared here. All state writes in the dispatcher go
 * through this module — nothing may UPDATE a row's state directly.
 *
 * Legal transitions (exhaustive):
 *
 *   discovered → pending | cancelled
 *   pending    → running | cancelled
 *   running    → succeeded | failed | cancelled
 *   succeeded  → ∅ (terminal)
 *   failed     → ∅ (terminal)
 *   cancelled  → ∅ (terminal)
 *
 * The GitHub `agent:ready` label is the edge-side discovery signal only;
 * whether an issue may be (re-)enqueued is decided by the `dispatches`
 * row via the store — a `running` (or `pending`/`discovered`) row blocks
 * re-enqueue, and terminal states can never be resurrected to `running`.
 */

export type DispatchState =
  | "discovered"
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export const DISPATCH_STATES: readonly DispatchState[] = [
  "discovered",
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
];

/** States that end a dispatch cycle — no outgoing transitions. */
export const TERMINAL_STATES: ReadonlySet<DispatchState> = new Set([
  "succeeded",
  "failed",
  "cancelled",
] satisfies DispatchState[]);

/**
 * States of a dispatch that is still live. While a row is in one of these
 * states the issue must not be re-discovered/enqueued elsewhere.
 */
export const ACTIVE_STATES: readonly DispatchState[] = [
  "discovered",
  "pending",
  "running",
] satisfies DispatchState[];

/**
 * States counted as queue backlog for the autoscaler: discovered/pending
 * rows are work that has not been launched yet. Running work is already
 * counted by the launcher, not the backlog.
 */
export const BACKLOG_STATES: readonly DispatchState[] = [
  "discovered",
  "pending",
] satisfies DispatchState[];

const LEGAL_TRANSITIONS: Readonly<Record<DispatchState, readonly DispatchState[]>> = {
  discovered: ["pending", "cancelled"],
  pending: ["running", "cancelled"],
  running: ["succeeded", "failed", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
};

/** Thrown when an illegal state transition is attempted. */
export class IllegalTransitionError extends Error {
  constructor(
    public readonly from: DispatchState,
    public readonly to: DispatchState,
  ) {
    super(`Illegal dispatch state transition: ${from} → ${to}`);
    this.name = "IllegalTransitionError";
  }
}

/** Pure predicate: is `from → to` a legal transition? No I/O, deterministic. */
export function canTransition(from: DispatchState, to: DispatchState): boolean {
  if (!DISPATCH_STATES.includes(from) || !DISPATCH_STATES.includes(to)) {
    return false;
  }
  return LEGAL_TRANSITIONS[from].includes(to);
}

/**
 * Apply a transition, returning the new state. Throws IllegalTransitionError
 * on any transition not declared legal above — including self-loops and
 * terminal-state resurrections.
 */
export function transition(from: DispatchState, to: DispatchState): DispatchState {
  if (!canTransition(from, to)) {
    throw new IllegalTransitionError(from, to);
  }
  return to;
}
