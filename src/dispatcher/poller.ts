/**
 * GitHub poller — the dispatcher's discovery half (issue #34).
 *
 * Runs the shared `agent:ready` discovery query (see ./discovery.ts, the
 * factored-out twin of the daemon's `runAuto` discovery), then suppresses
 * anything the `dispatches` store says is already live: a discovered,
 * pending, or running row blocks re-enqueue. Terminal rows do not block —
 * the GitHub edge-side signals (label removed, open agent PR, issue closed)
 * are what end a dispatch cycle for good.
 */

import type { DispatchStore } from "./store.js";
import {
  discoverCandidates,
  type DiscoveredIssue,
  type IssueDiscoveryClient,
} from "./discovery.js";

export interface IssuePollerDeps {
  client: IssueDiscoveryClient;
  store: DispatchStore;
  /** Approved repos to scan — the caller applies the self-repo filter. */
  repositories: readonly string[];
  log?: (message: string) => void;
}

export class IssuePoller {
  private readonly log: (message: string) => void;

  constructor(private readonly deps: IssuePollerDeps) {
    this.log = deps.log ?? ((message) => console.log(message));
  }

  /** Candidates right now: discovered on GitHub, not already in-flight. */
  async poll(): Promise<DiscoveredIssue[]> {
    const candidates = await discoverCandidates(
      this.deps.client,
      this.deps.repositories,
    );

    // Oldest first within a repo; stable across repos in scan order.
    const sorted = [...candidates].sort(
      (a, b) =>
        a.repository.localeCompare(b.repository) || a.issueNumber - b.issueNumber,
    );

    const result: DiscoveredIssue[] = [];
    for (const candidate of sorted) {
      const active = await this.deps.store.findActive(
        candidate.repository,
        candidate.issueNumber,
      );
      if (active) {
        this.log(
          `Skipping ${candidate.repository}#${candidate.issueNumber} — dispatch already ${active.state}.`,
        );
        continue;
      }
      result.push(candidate);
    }
    return result;
  }
}
