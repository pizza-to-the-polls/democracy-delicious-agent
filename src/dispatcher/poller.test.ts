/**
 * Tests for the IssuePoller. Dependency injection matches the style of
 * src/commands/run.test.ts: structural mocks, no module mocking, no network.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { IssuePoller } from "./poller.js";
import { InMemoryDispatchStore } from "./store.js";
import type { DiscoverableIssue, DiscoverablePullRequest } from "./discovery.js";

type MockIssue = DiscoverableIssue;
type MockPR = DiscoverablePullRequest;

interface ClientOverrides {
  searchIssues?: (repository: string, labels: string[]) => Promise<MockIssue[]>;
  listOpenPullRequests?: (repository: string) => Promise<MockPR[]>;
}

function mockClient(overrides: ClientOverrides = {}) {
  return {
    searchIssues:
      overrides.searchIssues ?? (async () => [] as MockIssue[]),
    listOpenPullRequests:
      overrides.listOpenPullRequests ?? (async () => [] as MockPR[]),
  };
}

function issue(number: number, overrides: Partial<MockIssue> = {}): MockIssue {
  return {
    number,
    title: `Issue #${number}`,
    body: null,
    labels: ["agent:ready"],
    ...overrides,
  };
}

function pr(headRefName: string, title?: string): MockPR {
  return { number: 1, title: title ?? headRefName, headRefName, baseRefName: "master" };
}

describe("IssuePoller", () => {
  it("finds agent:ready issues when GitHub returns them", async () => {
    const poller = new IssuePoller({
      client: mockClient({
        searchIssues: async () => [issue(10, { title: "Fix login" })],
      }),
      store: new InMemoryDispatchStore(),
      repositories: ["test-org/repo"],
    });

    const result = await poller.poll();
    assert.equal(result.length, 1);
    assert.equal(result[0]!.repository, "test-org/repo");
    assert.equal(result[0]!.issueNumber, 10);
    assert.equal(result[0]!.title, "Fix login");
  });

  it("skips issues that already have an open agent PR", async () => {
    const poller = new IssuePoller({
      client: mockClient({
        searchIssues: async () => [issue(10)],
        listOpenPullRequests: async () => [
          pr("agent/10-fix-something", "fix: Issue #10 fix something"),
        ],
      }),
      store: new InMemoryDispatchStore(),
      repositories: ["test-org/repo"],
    });

    assert.deepEqual(await poller.poll(), []);
  });

  it("skips issues whose dispatch is already discovered/pending/running", async () => {
    const store = new InMemoryDispatchStore();
    await store.create("test-org/repo", 10);
    await store.updateState("test-org/repo", 10, "pending");

    const poller = new IssuePoller({
      client: mockClient({ searchIssues: async () => [issue(10), issue(11)] }),
      store,
      repositories: ["test-org/repo"],
    });

    const result = await poller.poll();
    assert.deepEqual(
      result.map((c) => c.issueNumber),
      [11],
    );
  });

  it("does not treat a terminal row as blocking (edge-side signals decide)", async () => {
    const store = new InMemoryDispatchStore();
    await store.create("test-org/repo", 10);
    await store.updateState("test-org/repo", 10, "pending");
    await store.updateState("test-org/repo", 10, "running");
    await store.updateState("test-org/repo", 10, "succeeded");

    const poller = new IssuePoller({
      client: mockClient({ searchIssues: async () => [issue(10)] }),
      store,
      repositories: ["test-org/repo"],
    });

    // The store no longer blocks; GitHub (PR existence, label removal) is
    // what suppresses re-dispatch for finished cycles.
    const result = await poller.poll();
    assert.equal(result.length, 1);
  });

  it("reads the integration branch from a branch: label", async () => {
    const poller = new IssuePoller({
      client: mockClient({
        searchIssues: async () => [
          issue(10, { labels: ["agent:ready", "branch:feature/cloud-dispatch"] }),
        ],
      }),
      store: new InMemoryDispatchStore(),
      repositories: ["test-org/repo"],
    });

    const [candidate] = await poller.poll();
    assert.equal(candidate!.integrationBranch, "feature/cloud-dispatch");
  });

  it("reads the integration branch from the issue body when unlabeled", async () => {
    const poller = new IssuePoller({
      client: mockClient({
        searchIssues: async () => [
          issue(10, { body: "Blah\nIntegration branch: feature/body-branch\nBye" }),
        ],
      }),
      store: new InMemoryDispatchStore(),
      repositories: ["test-org/repo"],
    });

    const [candidate] = await poller.poll();
    assert.equal(candidate!.integrationBranch, "feature/body-branch");
  });

  it("defaults the integration branch to master", async () => {
    const poller = new IssuePoller({
      client: mockClient({ searchIssues: async () => [issue(10)] }),
      store: new InMemoryDispatchStore(),
      repositories: ["test-org/repo"],
    });

    const [candidate] = await poller.poll();
    assert.equal(candidate!.integrationBranch, "master");
  });

  it("returns oldest issues first within a repo", async () => {
    const poller = new IssuePoller({
      client: mockClient({
        searchIssues: async () => [issue(12), issue(10), issue(11)],
      }),
      store: new InMemoryDispatchStore(),
      repositories: ["test-org/repo"],
    });

    const result = await poller.poll();
    assert.deepEqual(
      result.map((c) => c.issueNumber),
      [10, 11, 12],
    );
  });

  it("scans every repository and filters PRs per repo", async () => {
    const calls: string[] = [];
    const poller = new IssuePoller({
      client: mockClient({
        searchIssues: async (repo) => {
          calls.push(`search:${repo}`);
          return [issue(10)];
        },
        listOpenPullRequests: async (repo) => {
          calls.push(`prs:${repo}`);
          return repo === "test-org/other"
            ? [pr("agent/10-fixture", "fix: Issue #10 fixture")]
            : [];
        },
      }),
      store: new InMemoryDispatchStore(),
      repositories: ["test-org/other", "test-org/repo"],
    });

    const result = await poller.poll();
    // PR call happens once per repo, before the issue search.
    assert.deepEqual(calls, [
      "prs:test-org/other",
      "search:test-org/other",
      "prs:test-org/repo",
      "search:test-org/repo",
    ]);
    // #10 in `other` is suppressed by its PR; the same number in `repo` isn't.
    assert.deepEqual(
      result.map((c) => c.repository),
      ["test-org/repo"],
    );
  });

  it("returns no candidates when the backlog is clear", async () => {
    const poller = new IssuePoller({
      client: mockClient(),
      store: new InMemoryDispatchStore(),
      repositories: ["test-org/repo"],
    });

    assert.deepEqual(await poller.poll(), []);
  });
});
