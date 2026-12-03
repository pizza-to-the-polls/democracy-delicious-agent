/**
 * Enqueuer — wraps discovered issues onto the `dispatch` queue (issue #34).
 * Thin, side-effect-free beyond the queue port itself: idempotency and
 * bookkeeping (job ids) live in the queue adapter / store.
 */

import type { DispatchQueue } from "./queue.js";
import { type DispatchJobData, jobIdFor } from "./job.js";
import type { DiscoveredIssue } from "./discovery.js";

function jobData(issue: DiscoveredIssue): DispatchJobData {
  return {
    repository: issue.repository,
    issueNumber: issue.issueNumber,
    title: issue.title,
    integrationBranch: issue.integrationBranch,
  };
}

export class DispatchEnqueuer {
  constructor(private readonly queue: DispatchQueue) {}

  /** Enqueue one issue; returns the queue job id (stable per repo+issue). */
  async enqueue(issue: DiscoveredIssue): Promise<string> {
    return this.queue.add(jobData(issue), { jobId: jobIdFor(jobData(issue)) });
  }

  /** Enqueue in order; every submitted issue gets its own job id. */
  async enqueueBatch(issues: readonly DiscoveredIssue[]): Promise<string[]> {
    const ids: string[] = [];
    for (const issue of issues) {
      ids.push(await this.enqueue(issue));
    }
    return ids;
  }
}
