/**
 * Worker-count autoscaler — the dispatcher *is* the autoscaler
 * (architecture-recommendation.md §3.5): workers launched per tick =
 * min(concurrencyCap, queueBacklog). No ASG, no warm pool; queue depth is
 * the only signal.
 */

/** Default cap mirrors `limits.globalConcurrency` (agent.yml). */
export const DEFAULT_CONCURRENCY_CAP = 2;

/**
 * Compute how many workers to launch: never more than the cap, never more
 * than the backlog, never negative. Throws on negative or non-integer input
 * (fail closed — a bad metric must not silently over-provision).
 */
export function computeWorkerCount(cap: number, backlog: number): number {
  if (!Number.isInteger(cap) || !Number.isInteger(backlog)) {
    throw new TypeError(
      `computeWorkerCount expects integers, got cap=${cap} backlog=${backlog}`,
    );
  }
  if (cap < 0 || backlog < 0) {
    throw new RangeError(
      `computeWorkerCount expects non-negative inputs, got cap=${cap} backlog=${backlog}`,
    );
  }
  return Math.min(cap, backlog);
}
