/**
 * Shared `agent:ready` discovery (issue #34).
 *
 * The exact discovery logic the laptop daemon used in src/commands/run.ts
 * (`runAuto`), factored out so both the daemon and the cloud dispatcher
 * (src/dispatcher/) run the *same* query and filtering:
 *
 *   - per-repo: list open PRs once (no N+1), then search open issues
 *     labeled `agent:ready` (oldest first, per GitHub `sort=created&direction=asc`)
 *   - skip issues that already have an open agent PR (branch-name prefix or
 *     title heuristic) — the PR is the edge-side "already being worked" signal
 *   - integration branch from a `branch:...` label, falling back to an
 *     "Integration branch: …" body hint, else the default branch
 */

/** Shape of an issue as discovery sees it (subset of the GitHub payload). */
export interface DiscoverableIssue {
  number: number;
  title: string;
  body: string | null;
  labels: string[];
}

/** Shape of a PR as discovery sees it (subset of the GitHub payload). */
export interface DiscoverablePullRequest {
  number: number;
  title: string;
  headRefName: string;
  baseRefName: string;
}

/**
 * Structural discovery client — `GitHubClient` satisfies it (its returned
 * issue/PR payloads carry these fields plus extras like `html_url`, which is
 * fine for non-literal assignability); tests pass plain mocks.
 */
export interface IssueDiscoveryClient {
  searchIssues(repository: string, labels: string[]): Promise<DiscoverableIssue[]>;
  listOpenPullRequests(repository: string): Promise<DiscoverablePullRequest[]>;
}

export const DEFAULT_INTEGRATION_BRANCH = "master";

/** One discoverable unit of work, as handed to the enqueuer. */
export interface DiscoveredIssue {
  repository: string;
  issueNumber: number;
  title: string;
  /** `branch:` label > body hint > default branch. */
  integrationBranch: string;
}

/** Integration branch from labels, falling back to a body hint. */
export function findIntegrationBranch(issue: DiscoverableIssue): string {
  for (const label of issue.labels) {
    if (label.startsWith("branch:")) {
      return label.slice("branch:".length);
    }
  }
  if (issue.body) {
    const match = issue.body.match(/[Ii]ntegration\s*branch:\s*(\S+)/);
    if (match) return match[1]!;
  }
  return DEFAULT_INTEGRATION_BRANCH;
}

/** Does this issue already have an open agent PR in flight? */
export function hasActivePR(
  openPRs: readonly DiscoverablePullRequest[],
  issue: DiscoverableIssue,
): boolean {
  return openPRs.some(
    (pr) =>
      pr.headRefName.startsWith(`agent/${issue.number}-`) ||
      (pr.title.includes(`#${issue.number}`) &&
        pr.title.includes(issue.title.slice(0, 20))),
  );
}

/**
 * Discover agent:ready issues without active PRs across `repositories`,
 * in repository order, oldest issues first within each repo.
 */
export async function discoverCandidates(
  client: IssueDiscoveryClient,
  repositories: readonly string[],
): Promise<DiscoveredIssue[]> {
  const candidates: DiscoveredIssue[] = [];

  for (const repository of repositories) {
    // Fetch open PRs once per repo (not per issue) to avoid N+1 API calls.
    const openPRs = await client.listOpenPullRequests(repository);
    const issues = await client.searchIssues(repository, ["agent:ready"]);

    for (const issue of issues) {
      if (hasActivePR(openPRs, issue)) continue; // Skip — already being worked.
      candidates.push({
        repository,
        issueNumber: issue.number,
        title: issue.title,
        integrationBranch: findIntegrationBranch(issue),
      });
    }
  }

  return candidates;
}
