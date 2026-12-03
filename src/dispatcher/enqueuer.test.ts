/**
 * Tests for the enqueuer: job data shape, stable job ids, batching, and
 * dedupe behavior (idempotent re-enqueue of a live job).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DispatchEnqueuer } from "./enqueuer.js";
import { InProcessQueue } from "./queue.js";
import type { DiscoveredIssue } from "./discovery.js";

function issue(number: number, repository = "test-org/repo"): DiscoveredIssue {
  return {
    repository,
    issueNumber: number,
    title: `Issue #${number}`,
    integrationBranch: "master",
  };
}

describe("DispatchEnqueuer", () => {
  it("adds a job with the correct data payload and stable job id", async () => {
    const queue = new InProcessQueue();
    const enqueuer = new DispatchEnqueuer(queue);

    const jobId = await enqueuer.enqueue(issue(10));

    assert.equal(jobId, "test-org-repo-10");
    const job = await queue.reserve();
    assert.equal(job?.id, "test-org-repo-10");
    assert.deepEqual(job?.data, {
      repository: "test-org/repo",
      issueNumber: 10,
      title: "Issue #10",
      integrationBranch: "master",
    });
  });

  it("encodes slashes in the repository so job ids are queue-safe", async () => {
    const enqueuer = new DispatchEnqueuer(new InProcessQueue());
    const jobId = await enqueuer.enqueue(issue(7, "pizza-to-the-polls/pizzabase"));
    assert.equal(jobId, "pizza-to-the-polls-pizzabase-7");
  });

  it("enqueueBatch preserves submission order", async () => {
    const queue = new InProcessQueue();
    const enqueuer = new DispatchEnqueuer(queue);

    const ids = await enqueuer.enqueueBatch([issue(3), issue(1), issue(2)]);

    assert.deepEqual(ids, ["test-org-repo-3", "test-org-repo-1", "test-org-repo-2"]);
    const first = await queue.reserve();
    const second = await queue.reserve();
    assert.equal(first?.data.issueNumber, 3);
    assert.equal(second?.data.issueNumber, 1);
  });

  it("re-enqueueing a live job id dedupes instead of duplicating (BullMQ jobId semantics)", async () => {
    const queue = new InProcessQueue();
    const enqueuer = new DispatchEnqueuer(queue);

    const first = await enqueuer.enqueue(issue(10));
    const second = await enqueuer.enqueue(issue(10));

    assert.equal(first, second);
    const stats = await queue.stats();
    assert.equal(stats.waiting, 1); // only one live job
  });

  it("allows re-enqueue after the first job was consumed and acknowledged", async () => {
    const queue = new InProcessQueue();
    const enqueuer = new DispatchEnqueuer(queue);

    await enqueuer.enqueue(issue(10));
    const job = await queue.reserve();
    job?.done(true);

    const again = await enqueuer.enqueue(issue(10));
    assert.equal(again, "test-org-repo-10");
    const stats = await queue.stats();
    assert.equal(stats.waiting, 1);
    assert.equal(stats.completed, 1);
  });
});
