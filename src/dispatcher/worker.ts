/**
 * Dispatch worker pool (issue #34).
 *
 * The dispatcher *is* the autoscaler (architecture-recommendation.md §3.5):
 * each tick launches `min(concurrencyCap, queueBacklog)` concurrent consume
 * passes against the queue. The cap comes from config (default 2, mirroring
 * `limits.globalConcurrency`); the backlog is live work not yet launched.
 */

import { computeWorkerCount } from "./autoscaler.js";
import type { DispatchQueue } from "./queue.js";
import type { DispatchConsumer } from "./consumer.js";

export interface DispatchWorkerDeps {
  queue: DispatchQueue;
  consumer: DispatchConsumer;
  /** Max workers per tick — from config, default 2 (limits.globalConcurrency). */
  concurrencyCap: number;
  /** Live backlog signal (discovered + pending dispatch rows). */
  getBacklog: () => Promise<number>;
  log?: (message: string) => void;
}

export class DispatchWorker {
  private readonly log: (message: string) => void;

  constructor(private readonly deps: DispatchWorkerDeps) {
    this.log = deps.log ?? ((message) => console.log(message));
  }

  /**
   * One tick: reserve and process up to `min(cap, backlog)` jobs
   * concurrently. Returns the number of jobs processed (0 when the queue is
   * idle or the cap/backlog is zero).
   */
  async tick(): Promise<number> {
    const backlog = await this.deps.getBacklog();
    const slots = computeWorkerCount(this.deps.concurrencyCap, backlog);
    let processed = 0;

    await Promise.all(
      Array.from({ length: slots }, async () => {
        const job = await this.deps.queue.reserve();
        if (!job) return;
        processed++;
        try {
          await this.deps.consumer.process(job);
          job.done(true);
        } catch (err) {
          this.log(
            `Dispatch job ${job.id} failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          job.done(false);
        }
      }),
    );

    return processed;
  }
}
