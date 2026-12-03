/**
 * The unit of work on the `dispatch` queue (issue #34).
 */

export const DISPATCH_QUEUE_NAME = "dispatch";

export interface DispatchJobData {
  repository: string;
  issueNumber: number;
  title: string;
  /** Resolved integration branch (default branch included). */
  integrationBranch: string;
}

/** BullMQ-style dedupe id: one live job per (repository, issue). */
export function jobIdFor(data: Pick<DispatchJobData, "repository" | "issueNumber">): string {
  return `${data.repository.replace("/", "-")}-${data.issueNumber}`;
}
