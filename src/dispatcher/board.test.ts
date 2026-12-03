/**
 * Tests for the /admin/queues read model (local, JSON-only for now; Bull
 * Board UI mounting rides a later phase).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { startQueueBoard } from "./board.js";
import { InProcessQueue } from "./queue.js";

describe("startQueueBoard", () => {
  it("serves queue stats as JSON at /admin/queues", async () => {
    const queue = new InProcessQueue();
    await queue.add(
      {
        repository: "test-org/repo",
        issueNumber: 1,
        title: "t",
        integrationBranch: "master",
      },
      { jobId: "job-1" },
    );

    const board = await startQueueBoard({ queue, queueName: "dispatch", port: 0 });
    try {
      const response = await fetch(`http://127.0.0.1:${board.port}/admin/queues`);
      assert.equal(response.status, 200);
      const payload = (await response.json()) as {
        queues: Array<{ name: string; waiting: number; backend: string }>;
      };
      assert.equal(payload.queues.length, 1);
      assert.equal(payload.queues[0]?.name, "dispatch");
      assert.equal(payload.queues[0]?.waiting, 1);
      assert.equal(payload.queues[0]?.backend, "memory");
    } finally {
      await board.close();
    }
  });

  it("returns 404 for other paths and methods", async () => {
    const board = await startQueueBoard({
      queue: new InProcessQueue(),
      queueName: "dispatch",
      port: 0,
    });
    try {
      const missing = await fetch(`http://127.0.0.1:${board.port}/nope`);
      assert.equal(missing.status, 404);

      const posted = await fetch(`http://127.0.0.1:${board.port}/admin/queues`, {
        method: "POST",
      });
      assert.equal(posted.status, 404);
    } finally {
      await board.close();
    }
  });
});
