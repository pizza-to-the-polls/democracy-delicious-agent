/**
 * Tests for the dispatch persistence port and its in-memory adapter.
 * The state machine contract is exercised here too: every write funnels
 * through `updateState`, which validates transitions.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DuplicateDispatchError,
  InMemoryDispatchStore,
  UnknownDispatchError,
} from "./store.js";
import { IllegalTransitionError } from "./state-machine.js";

describe("InMemoryDispatchStore", () => {
  it("creates a discovered row with id, timestamps, and null ids", async () => {
    const store = new InMemoryDispatchStore();
    const record = await store.create("test-org/repo", 10);

    assert.equal(record.repository, "test-org/repo");
    assert.equal(record.issueNumber, 10);
    assert.equal(record.state, "discovered");
    assert.equal(record.jobId, null);
    assert.equal(record.ecsTaskId, null);
    assert.equal(record.errorMessage, null);
    assert.match(record.createdAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(record.createdAt, record.updatedAt);
  });

  it("blocks re-enqueue while a row is active (DuplicateDispatchError)", async () => {
    const store = new InMemoryDispatchStore();
    await store.create("test-org/repo", 10);
    await assert.rejects(
      () => store.create("test-org/repo", 10),
      (err: unknown) => {
        assert.ok(err instanceof DuplicateDispatchError);
        assert.equal(err.repository, "test-org/repo");
        assert.equal(err.issueNumber, 10);
        return true;
      },
    );
  });

  it("does not block re-enqueue after a terminal state (new dispatch cycle)", async () => {
    const store = new InMemoryDispatchStore();
    const first = await store.create("test-org/repo", 10);
    await store.updateState("test-org/repo", 10, "pending");
    await store.updateState("test-org/repo", 10, "running");
    await store.updateState("test-org/repo", 10, "succeeded");

    const second = await store.create("test-org/repo", 10);
    assert.ok(second.id > first.id);
    assert.equal(second.state, "discovered");
  });

  it("findActive returns the live row and null for terminal/missing rows", async () => {
    const store = new InMemoryDispatchStore();
    assert.equal(await store.findActive("test-org/repo", 10), null);

    await store.create("test-org/repo", 10);
    const active = await store.findActive("test-org/repo", 10);
    assert.equal(active?.state, "discovered");

    await store.updateState("test-org/repo", 10, "cancelled");
    assert.equal(await store.findActive("test-org/repo", 10), null);
  });

  it("applies legal transitions and returns the updated record", async () => {
    const store = new InMemoryDispatchStore();
    await store.create("test-org/repo", 10);
    const pending = await store.updateState("test-org/repo", 10, "pending");
    assert.equal(pending.state, "pending");

    const running = await store.updateState(
      "test-org/repo",
      10,
      "running",
    );
    assert.equal(running.state, "running");
    assert.ok(running.updatedAt >= pending.updatedAt);
  });

  it("records the error message on failure", async () => {
    const store = new InMemoryDispatchStore();
    await store.create("test-org/repo", 10);
    await store.updateState("test-org/repo", 10, "pending");
    await store.updateState("test-org/repo", 10, "running");
    const failed = await store.updateState(
      "test-org/repo",
      10,
      "failed",
      "task OOMed",
    );
    assert.equal(failed.state, "failed");
    assert.equal(failed.errorMessage, "task OOMed");
  });

  it("rejects illegal transitions via the state machine", async () => {
    const store = new InMemoryDispatchStore();
    await store.create("test-org/repo", 10);
    // Skip pending: discovered → running is illegal.
    await assert.rejects(
      () => store.updateState("test-org/repo", 10, "running"),
      IllegalTransitionError,
    );
    // Terminal resurrection: succeeded → running is illegal.
    await store.updateState("test-org/repo", 10, "pending");
    await store.updateState("test-org/repo", 10, "running");
    await store.updateState("test-org/repo", 10, "succeeded");
    await assert.rejects(
      () => store.updateState("test-org/repo", 10, "running"),
      IllegalTransitionError,
    );
  });

  it("throws UnknownDispatchError when writing state for an unknown issue", async () => {
    const store = new InMemoryDispatchStore();
    await assert.rejects(
      () => store.updateState("test-org/repo", 99, "pending"),
      UnknownDispatchError,
    );
    await assert.rejects(
      () => store.updateJobId("test-org/repo", 99, "job-1"),
      UnknownDispatchError,
    );
    await assert.rejects(
      () => store.updateEcsTask("test-org/repo", 99, "task-1"),
      UnknownDispatchError,
    );
  });

  it("persists jobId and ecsTaskId", async () => {
    const store = new InMemoryDispatchStore();
    await store.create("test-org/repo", 10);
    await store.updateJobId("test-org/repo", 10, "test-org-repo-10");
    await store.updateState("test-org/repo", 10, "pending");
    await store.updateEcsTask("test-org/repo", 10, "task-arn-1");

    const active = await store.findActive("test-org/repo", 10);
    assert.equal(active?.jobId, "test-org-repo-10");
    assert.equal(active?.ecsTaskId, "task-arn-1");
  });

  it("getBacklog counts discovered+pending rows, not running/terminal", async () => {
    const store = new InMemoryDispatchStore();
    assert.equal(await store.getBacklog(), 0);

    await store.create("test-org/repo", 1); // discovered
    await store.create("test-org/repo", 2); // discovered
    await store.updateState("test-org/repo", 2, "pending");
    assert.equal(await store.getBacklog(), 2);

    await store.updateState("test-org/repo", 2, "running");
    assert.equal(await store.getBacklog(), 1); // running is launched, not backlog

    await store.updateState("test-org/repo", 2, "succeeded");
    await store.create("test-org/repo", 3);
    await store.updateState("test-org/repo", 3, "cancelled");
    assert.equal(await store.getBacklog(), 1);
  });

  it("listRecent returns the newest rows first, limited", async () => {
    const store = new InMemoryDispatchStore();
    await store.create("test-org/repo", 1);
    await store.create("test-org/repo", 2);
    await store.create("test-org/repo", 3);

    const recent = await store.listRecent(2);
    assert.equal(recent.length, 2);
    assert.deepEqual(
      recent.map((r) => r.issueNumber),
      [3, 2],
    );
  });

  it("returns defensive copies (mutation cannot corrupt the store)", async () => {
    const store = new InMemoryDispatchStore();
    const record = await store.create("test-org/repo", 10);
    record.state = "succeeded"; // tamper
    const active = await store.findActive("test-org/repo", 10);
    assert.equal(active?.state, "discovered");
  });
});
