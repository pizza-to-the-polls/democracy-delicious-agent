/**
 * Tests for the dispatch consumer: state transitions around the per-run
 * worker launch, ECS task bookkeeping, failure recording, and race-safety
 * (skips when the row is no longer pending).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DispatchConsumer, StubEcsTaskLauncher } from "./consumer.js";
import { InMemoryDispatchStore } from "./store.js";
import type { DispatchJob } from "./consumer.js";

function job(issueNumber: number, repository = "test-org/repo"): DispatchJob {
  return {
    id: `${repository.replace("/", "-")}-${issueNumber}`,
    data: {
      repository,
      issueNumber,
      title: `Issue #${issueNumber}`,
      integrationBranch: "feature/x",
    },
  };
}

/** A store row that is `pending`, as the dispatcher leaves it after enqueue. */
async function pendingRow(store: InMemoryDispatchStore, issueNumber: number) {
  await store.create("test-org/repo", issueNumber);
  await store.updateState("test-org/repo", issueNumber, "pending");
}

describe("DispatchConsumer", () => {
  it("transitions pending → running → succeeded and records the task id", async () => {
    const store = new InMemoryDispatchStore();
    await pendingRow(store, 10);
    const launcher = new StubEcsTaskLauncher();
    const consumer = new DispatchConsumer({ store, launcher });

    await consumer.process(job(10));

    const record = await store.findActive("test-org/repo", 10);
    assert.equal(record, null); // terminal
    const recent = await store.listRecent(1);
    assert.equal(recent[0]?.state, "succeeded");
    assert.equal(recent[0]?.ecsTaskId, "stub-task-10");
    assert.equal(launcher.launched.length, 1);
    assert.equal(launcher.launched[0]?.issueNumber, 10);
    assert.equal(launcher.launched[0]?.integrationBranch, "feature/x");
    assert.equal(launcher.launched[0]?.jobId, "test-org-repo-10");
  });

  it("transitions pending → running → failed and rethrows on launch failure", async () => {
    const store = new InMemoryDispatchStore();
    await pendingRow(store, 20);
    const launcher = new StubEcsTaskLauncher({ failIssues: new Set([20]) });
    const consumer = new DispatchConsumer({ store, launcher });

    await assert.rejects(
      () => consumer.process(job(20)),
      /stub run failed for test-org\/repo#20/,
    );

    const recent = await store.listRecent(1);
    assert.equal(recent[0]?.state, "failed");
    assert.match(recent[0]?.errorMessage ?? "", /stub run failed/);
  });

  it("records the failure when the launcher throws before any task exists", async () => {
    const store = new InMemoryDispatchStore();
    await pendingRow(store, 30);
    const launcher = {
      launch: async () => {
        throw new Error("RunTask throttled");
      },
    };
    const consumer = new DispatchConsumer({ store, launcher });

    await assert.rejects(() => consumer.process(job(30)), /RunTask throttled/);

    const recent = await store.listRecent(1);
    assert.equal(recent[0]?.state, "failed");
    assert.equal(recent[0]?.errorMessage, "RunTask throttled");
    // No task id was invented for a run that never launched.
    assert.equal(recent[0]?.ecsTaskId, null);
  });

  it("skips when there is no dispatch row (cancellation race)", async () => {
    const store = new InMemoryDispatchStore();
    const launcher = new StubEcsTaskLauncher();
    const consumer = new DispatchConsumer({ store, launcher });

    await consumer.process(job(40)); // no row at all

    assert.equal(launcher.launched.length, 0);
    assert.equal(await store.findActive("test-org/repo", 40), null);
  });

  it("skips when the row is not pending (e.g. already running or terminal)", async () => {
    const store = new InMemoryDispatchStore();
    await store.create("test-org/repo", 50);
    await store.updateState("test-org/repo", 50, "pending");
    await store.updateState("test-org/repo", 50, "running");
    const launcher = new StubEcsTaskLauncher();
    const consumer = new DispatchConsumer({ store, launcher });

    await consumer.process(job(50)); // running, not pending → skip

    assert.equal(launcher.launched.length, 0);
    const recent = await store.listRecent(1);
    assert.equal(recent[0]?.state, "running"); // untouched
  });

  it("does not resurrect a terminal row (cancelled job stays cancelled)", async () => {
    const store = new InMemoryDispatchStore();
    await store.create("test-org/repo", 60);
    await store.updateState("test-org/repo", 60, "pending");
    await store.updateState("test-org/repo", 60, "cancelled");
    const launcher = new StubEcsTaskLauncher();
    const consumer = new DispatchConsumer({ store, launcher });

    await consumer.process(job(60));

    assert.equal(launcher.launched.length, 0);
    const recent = await store.listRecent(1);
    assert.equal(recent[0]?.state, "cancelled");
  });
});
