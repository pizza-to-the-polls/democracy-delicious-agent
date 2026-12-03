/**
 * Tests for the queue port: the in-process adapter's queue semantics
 * (dedupe by job id, FIFO reserve, ack/nack, stats) and the backend factory
 * (memory default; redis fails closed with an actionable message when the
 * optional bullmq driver is absent).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { InProcessQueue, createDispatchQueue } from "./queue.js";
import type { DispatchJobData } from "./job.js";

function data(issueNumber: number): DispatchJobData {
  return {
    repository: "test-org/repo",
    issueNumber,
    title: `Issue #${issueNumber}`,
    integrationBranch: "master",
  };
}

describe("InProcessQueue", () => {
  it("adds and reserves jobs FIFO", async () => {
    const queue = new InProcessQueue();
    await queue.add(data(2), { jobId: "job-2" });
    await queue.add(data(1), { jobId: "job-1" });

    const first = await queue.reserve();
    const second = await queue.reserve();
    assert.equal(first?.id, "job-2");
    assert.equal(second?.id, "job-1");
    assert.equal(await queue.reserve(), null);
  });

  it("defaults the job id from the payload", async () => {
    const queue = new InProcessQueue();
    const id = await queue.add(data(9));
    assert.equal(id, "test-org/repo-9");
  });

  it("dedupes a live job id without duplicating work", async () => {
    const queue = new InProcessQueue();
    const first = await queue.add(data(5), { jobId: "job-5" });
    const second = await queue.add(data(5), { jobId: "job-5" });
    assert.equal(first, second);

    await queue.reserve();
    // The reserved job is live until acknowledged; a re-add is still deduped.
    const third = await queue.add(data(5), { jobId: "job-5" });
    assert.equal(third, "job-5");
    assert.equal(await queue.reserve(), null); // nothing new was queued
  });

  it("acknowledging (done) frees the job id and updates stats", async () => {
    const queue = new InProcessQueue();
    await queue.add(data(1), { jobId: "job-1" });
    const job = await queue.reserve();
    job?.done(true);

    const stats = await queue.stats();
    assert.equal(stats.completed, 1);
    assert.equal(stats.active, 0);
    assert.equal(stats.waiting, 0);
  });

  it("nacking (done(false)) counts as failed", async () => {
    const queue = new InProcessQueue();
    await queue.add(data(1), { jobId: "job-1" });
    const job = await queue.reserve();
    job?.done(false);

    const stats = await queue.stats();
    assert.equal(stats.failed, 1);
    assert.equal(stats.completed, 0);
  });

  it("double-done is a no-op (ack is idempotent)", async () => {
    const queue = new InProcessQueue();
    await queue.add(data(1), { jobId: "job-1" });
    const job = await queue.reserve();
    job?.done(true);
    job?.done(false); // second call ignored

    const stats = await queue.stats();
    assert.equal(stats.completed, 1);
    assert.equal(stats.failed, 0);
  });

  it("reports active (reserved, unacked) jobs in stats", async () => {
    const queue = new InProcessQueue();
    await queue.add(data(1), { jobId: "job-1" });
    await queue.add(data(2), { jobId: "job-2" });
    await queue.reserve();

    const stats = await queue.stats();
    assert.equal(stats.waiting, 1);
    assert.equal(stats.active, 1);
    assert.equal(stats.backend, "memory");
  });

  it("close stops admissions and reservations", async () => {
    const queue = new InProcessQueue();
    await queue.close();
    await assert.rejects(() => queue.add(data(1)), /closed/);
    assert.equal(await queue.reserve(), null);
  });
});

describe("createDispatchQueue", () => {
  it("memory backend returns an InProcessQueue", async () => {
    const queue = await createDispatchQueue({ backend: "memory" });
    assert.equal(queue.backend, "memory");
    await queue.close();
  });

  it("redis backend fails closed with an actionable message when bullmq is not installed", async () => {
    // Documented skip: only meaningful while the optional bullmq driver is
    // absent from this environment — when it is installed (e.g. after a
    // full `npm ci` with network), the failure path can't be exercised here.
    const moduleName = "bullmq";
    try {
      await import(moduleName);
      return; // driver installed — failure path not exercisable
    } catch {
      // expected in this environment
    }
    await assert.rejects(
      () =>
        createDispatchQueue({
          backend: "redis",
          redisUrl: "redis://localhost:6379",
        }),
      /bullmq \+ ioredis/,
    );
  });

  it("redis backend without redisUrl fails closed before touching drivers", async () => {
    await assert.rejects(
      () => createDispatchQueue({ backend: "redis" }),
      /requires dispatch\.redisUrl/,
    );
  });
});
