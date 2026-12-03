/**
 * Dispatcher integration tests (issue #34): the full dispatch loop —
 * discovery → dedupe/create → enqueue → autoscaled consume → RunTask-mock →
 * state transitions — plus the Redis/BullMQ backend path when the optional
 * drivers and a local Redis (docker) are available.
 *
 * No network and no services are required for the in-process suites; the
 * Redis suite self-skips with a documented reason when bullmq or Redis is
 * unavailable in the environment (optional-dependency design, see
 * src/dispatcher/queue.ts).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  runDispatchCycle,
  buildDispatcher,
  isInFreezeWindow,
  resolveDispatchConfig,
  type FreezeWindowConfig,
} from "./dispatcher.js";
import { StubEcsTaskLauncher } from "./consumer.js";
import { InProcessQueue, createDispatchQueue } from "./queue.js";
import { InMemoryDispatchStore } from "./store.js";
import type { AgentConfig } from "../config.js";
import { dispatchDefaults } from "../config.js";
import type { DispatchDeps } from "./dispatcher.js";

const config: AgentConfig = {
  github: {
    organization: "test-org",
    appId: 1,
    installationId: 1,
    projectNumber: 1,
    repositories: [
      "test-org/repo",
      "pizza-to-the-polls/democracy-delicious-agent",
    ],
  },
  paths: {
    githubPrivateKey: "~/.config/test.pem",
    environmentFile: "~/.config/test.env",
    workspace: "~/test-workspace",
  },
  models: {
    planner: { id: "test-model", thinking: "low" },
    executor: { id: "test-model", thinking: "low" },
    reviewer: { id: "test-model", thinking: "low" },
  },
  repositories: {
    "test-org/repo": { nodeVersion: "22", checks: { full: [] } },
  },
  budget: { dailyUsd: 100, autonomousStopUsd: 200, absoluteUsd: 500 },
  limits: {
    globalConcurrency: 3,
    issueWallClockMinutes: 45,
    maxModelTurns: 30,
    maxTestRuns: 4,
    maxRepairCycles: 3,
  },
};

function mockClient(issues: Array<{ number: number; title: string }>): DispatchDeps["client"] {
  return {
    searchIssues: async () =>
      issues.map((i) => ({
        number: i.number,
        title: i.title,
        body: null as string | null,
        labels: ["agent:ready"],
      })),
    listOpenPullRequests: async () => [],
  };
}

interface BuildOptions {
  issues: Array<{ number: number; title: string }>;
  cap?: number;
  launcher?: StubEcsTaskLauncher;
  log?: (message: string) => void;
  freezeWindow?: FreezeWindowConfig;
}

async function buildComponents(options: BuildOptions) {
  const store = new InMemoryDispatchStore();
  const queue = new InProcessQueue();
  const launcher = options.launcher ?? new StubEcsTaskLauncher();
  return buildDispatcher(
    {
      ...config,
      dispatch: {
        ...dispatchDefaults,
        concurrencyCap: options.cap ?? 2,
        freezeWindow: options.freezeWindow ?? { enabled: false, windows: [] },
      },
    },
    {
      client: mockClient(options.issues),
      store,
      queue,
      launcher,
      log: options.log ?? (() => {}),
    },
  );
}

describe("dispatcher — end-to-end (in-process)", () => {
  it("enqueue → consume → RunTask-mock → state transitions, end to end", async () => {
    const launcher = new StubEcsTaskLauncher();
    const components = await buildComponents({
      issues: [
        { number: 10, title: "Fix login" },
        { number: 11, title: "Add logout" },
      ],
      launcher,
    });

    const exit = await runDispatchCycle(components);

    assert.equal(exit, 0);
    // Both discovered issues were enqueued and consumed.
    assert.equal(launcher.launched.length, 2);
    assert.deepEqual(
      launcher.launched.map((r) => r.issueNumber).sort(),
      [10, 11],
    );
    // Every row went the full legal path and ended terminal-succeeded.
    for (const issueNumber of [10, 11]) {
      assert.equal(await components.store.findActive("test-org/repo", issueNumber), null);
    }
    const recent = await components.store.listRecent(10);
    assert.deepEqual(
      recent.map((r) => r.state).sort(),
      ["succeeded", "succeeded"],
    );
    assert.ok(recent.every((r) => r.ecsTaskId !== null));
    // Queue drained: everything completed, nothing waiting.
    const stats = await components.queue.stats();
    assert.equal(stats.waiting, 0);
    assert.equal(stats.completed, 2);
  });

  it("a live dispatch row blocks re-enqueue (no duplicate while pending)", async () => {
    const components = await buildComponents({
      issues: [{ number: 10, title: "Fix login" }],
    });

    // First cycle: enqueue only (consume nothing by draining the queue first).
    const candidates = await components.poller.poll();
    assert.equal(candidates.length, 1);
    await components.store.create("test-org/repo", 10);
    const jobId = await components.enqueuer.enqueue(candidates[0]!);
    await components.store.updateJobId("test-org/repo", 10, jobId);
    await components.store.updateState("test-org/repo", 10, "pending");

    // Second cycle while pending: the poller must not re-offer the issue.
    const again = await components.poller.poll();
    assert.deepEqual(again, []);
  });

  it("terminal rows do not block re-dispatch — the GitHub edge signals decide", async () => {
    const components = await buildComponents({
      issues: [{ number: 10, title: "Fix login" }],
    });

    await runDispatchCycle(components); // → succeeded
    await runDispatchCycle(components); // GitHub still says agent:ready, no PR

    const recent = await components.store.listRecent(10);
    assert.equal(recent.length, 2); // a second dispatch cycle was created
    assert.deepEqual(
      recent.map((r) => r.state).sort(),
      ["succeeded", "succeeded"],
    );
  });

  it("autoscaler: tick processes min(cap, backlog) jobs — cap throttles the backlog", async () => {
    const launcher = new StubEcsTaskLauncher();
    const components = await buildComponents({
      issues: [
        { number: 1, title: "A" },
        { number: 2, title: "B" },
        { number: 3, title: "C" },
      ],
      cap: 2,
      launcher,
    });

    // Enqueue all three without consuming.
    const candidates = await components.poller.poll();
    assert.equal(candidates.length, 3);
    for (const candidate of candidates) {
      await components.store.create(candidate.repository, candidate.issueNumber);
      const jobId = await components.enqueuer.enqueue(candidate);
      await components.store.updateJobId(candidate.repository, candidate.issueNumber, jobId);
      await components.store.updateState(candidate.repository, candidate.issueNumber, "pending");
    }

    // Backlog 3, cap 2 → exactly 2 workers this tick, never more than cap.
    const first = await components.worker.tick();
    assert.equal(first, 2);
    let stats = await components.queue.stats();
    assert.equal(stats.waiting, 1);

    // Backlog 1, cap 2 → 1 worker (never idles with backlog > 0).
    const second = await components.worker.tick();
    assert.equal(second, 1);
    stats = await components.queue.stats();
    assert.equal(stats.waiting, 0);

    // Backlog 0 → 0 workers, no idle launches.
    const third = await components.worker.tick();
    assert.equal(third, 0);
    assert.equal(launcher.launched.length, 3);
  });

  it("a failing run is recorded as failed and the cycle still exits clean", async () => {
    const launcher = new StubEcsTaskLauncher({ failIssues: new Set([10]) });
    const components = await buildComponents({
      issues: [{ number: 10, title: "Broken" }],
      launcher,
    });

    const exit = await runDispatchCycle(components);

    assert.equal(exit, 0); // worker failures are recorded, not fatal to the loop
    const recent = await components.store.listRecent(1);
    assert.equal(recent[0]?.state, "failed");
    assert.match(recent[0]?.errorMessage ?? "", /stub run failed/);
  });

  it("dry-run discovers but creates no rows, jobs, or launches", async () => {
    const launcher = new StubEcsTaskLauncher();
    const components = await buildComponents({
      issues: [{ number: 10, title: "Fix login" }],
      launcher,
    });

    const exit = await runDispatchCycle(components, { dryRun: true });

    assert.equal(exit, 0);
    assert.equal(launcher.launched.length, 0);
    assert.equal(await components.store.getBacklog(), 0);
    const stats = await components.queue.stats();
    assert.equal(stats.waiting, 0);
  });

  it("discovery failure fails the cycle (exit 1) without throwing", async () => {
    const components = await buildDispatcher(config, {
      client: {
        searchIssues: async () => {
          throw new Error("GitHub API down");
        },
        listOpenPullRequests: async () => [],
      },
      store: new InMemoryDispatchStore(),
      queue: new InProcessQueue(),
      launcher: new StubEcsTaskLauncher(),
      log: () => {},
    });

    const exit = await runDispatchCycle(components);

    assert.equal(exit, 1);
    assert.equal(await components.store.getBacklog(), 0);
  });

  it("buildDispatcher excludes the agent's own repo from discovery", async () => {
    const components = await buildComponents({ issues: [] });
    assert.deepEqual(components.repositories, ["test-org/repo"]);
  });

  it("buildDispatcher fails closed when a Postgres URL is configured (#49 not shipped)", async () => {
    await assert.rejects(
      () =>
        buildDispatcher({
          ...config,
          dispatch: {
            ...dispatchDefaults,
            postgresUrl: "postgres://localhost:5432/dispatch",
          },
        }),
      /#49 data plane/,
    );
  });
});

describe("dispatcher — election freeze-window policy (issue #35)", () => {
  /** Builds a UTC ISO-8601 window offset in minutes from now. */
  function windowFromNow(startMinutes: number, endMinutes: number): FreezeWindowConfig["windows"][number] {
    const now = Date.now();
    return {
      label: "test election",
      start: new Date(now + startMinutes * 60_000).toISOString(),
      end: new Date(now + endMinutes * 60_000).toISOString(),
    };
  }

  it("isInFreezeWindow returns the reason when a window encloses now", () => {
    const window = windowFromNow(-60, 60);
    const resolved = resolveDispatchConfig({
      ...config,
      dispatch: { ...dispatchDefaults, freezeWindow: { enabled: true, windows: [window] } },
    });
    const reason = isInFreezeWindow(resolved);
    assert.ok(reason);
    assert.match(reason, /Freeze window active: test election/);
  });

  it("isInFreezeWindow returns null outside every window", () => {
    const resolved = resolveDispatchConfig({
      ...config,
      dispatch: {
        ...dispatchDefaults,
        freezeWindow: { enabled: true, windows: [windowFromNow(-120, -60), windowFromNow(60, 120)] },
      },
    });
    assert.equal(isInFreezeWindow(resolved), null);
  });

  it("isInFreezeWindow is fail-open: disabled config freezes nothing, empty window list freezes nothing, malformed dates are ignored", () => {
    const active = windowFromNow(-60, 60);
    const disabled = resolveDispatchConfig({
      ...config,
      dispatch: { ...dispatchDefaults, freezeWindow: { enabled: false, windows: [active] } },
    });
    assert.equal(isInFreezeWindow(disabled), null);

    const empty = resolveDispatchConfig({
      ...config,
      dispatch: { ...dispatchDefaults, freezeWindow: { enabled: true, windows: [] } },
    });
    assert.equal(isInFreezeWindow(empty), null);

    const malformed = resolveDispatchConfig({
      ...config,
      dispatch: {
        ...dispatchDefaults,
        freezeWindow: { enabled: true, windows: [{ label: "broken", start: "not-a-date", end: "also-not-a-date" }] },
      },
    });
    assert.equal(isInFreezeWindow(malformed), null);
  });

  it("a freeze window inside its span skips the entire cycle: no rows, no enqueue, no launches", async () => {
    const launcher = new StubEcsTaskLauncher();
    const messages: string[] = [];
    const components = await buildComponents({
      issues: [{ number: 10, title: "Fix login" }],
      launcher,
      log: (m) => messages.push(m),
      freezeWindow: { enabled: true, windows: [windowFromNow(-60, 60)] },
    });

    const exit = await runDispatchCycle(components);

    assert.equal(exit, 0);
    assert.equal(launcher.launched.length, 0);
    assert.equal(await components.store.getBacklog(), 0);
    const stats = await components.queue.stats();
    assert.equal(stats.waiting, 0);
    assert.ok(
      messages.some((m) => /frozen — Freeze window active/.test(m)),
      `expected a freeze log line, got: ${JSON.stringify(messages)}`,
    );
  });

  it("the same window outside its span dispatches normally", async () => {
    const launcher = new StubEcsTaskLauncher();
    const components = await buildComponents({
      issues: [{ number: 10, title: "Fix login" }],
      launcher,
      freezeWindow: { enabled: true, windows: [windowFromNow(60, 120)] },
    });

    const exit = await runDispatchCycle(components);

    assert.equal(exit, 0);
    assert.equal(launcher.launched.length, 1);
    const recent = await components.store.listRecent(1);
    assert.equal(recent[0]?.state, "succeeded");
  });

  it("enabled=false resumes dispatching even with an active window declared", async () => {
    const launcher = new StubEcsTaskLauncher();
    const components = await buildComponents({
      issues: [{ number: 10, title: "Fix login" }],
      launcher,
      freezeWindow: { enabled: false, windows: [windowFromNow(-60, 60)] },
    });

    const exit = await runDispatchCycle(components);

    assert.equal(exit, 0);
    assert.equal(launcher.launched.length, 1);
  });

  it("enabled=true with no windows is a no-op, not a freeze", async () => {
    const launcher = new StubEcsTaskLauncher();
    const components = await buildComponents({
      issues: [{ number: 10, title: "Fix login" }],
      launcher,
      freezeWindow: { enabled: true, windows: [] },
    });

    const exit = await runDispatchCycle(components);

    assert.equal(exit, 0);
    assert.equal(launcher.launched.length, 1);
  });

  it("with multiple windows, only the active one freezes — the rest stay inert", async () => {
    const launcher = new StubEcsTaskLauncher();
    const messages: string[] = [];
    const components = await buildComponents({
      issues: [{ number: 10, title: "Fix login" }],
      launcher,
      log: (m) => messages.push(m),
      freezeWindow: {
        enabled: true,
        windows: [windowFromNow(-300, -120), windowFromNow(-60, 60), windowFromNow(120, 300)],
      },
    });

    const exit = await runDispatchCycle(components);

    assert.equal(exit, 0);
    assert.equal(launcher.launched.length, 0);
    assert.ok(messages.some((m) => /Freeze window active/.test(m)));
  });

  it("freeze also halts dry-run cycles (a halt means halt)", async () => {
    const launcher = new StubEcsTaskLauncher();
    const components = await buildComponents({
      issues: [{ number: 10, title: "Fix login" }],
      launcher,
      freezeWindow: { enabled: true, windows: [windowFromNow(-60, 60)] },
    });

    const exit = await runDispatchCycle(components, { dryRun: true });

    assert.equal(exit, 0);
    assert.equal(await components.store.getBacklog(), 0);
  });
});

describe("dispatcher — redis backend (optional, local Redis via docker)", () => {
  it("runs the same end-to-end cycle over BullMQ when bullmq + Redis are available", async (t) => {
    // Documented skip: bullmq/ioredis are optional runtime drivers (see
    // src/dispatcher/queue.ts). When absent, or when no local Redis is
    // listening, this suite skips rather than failing — the in-process
    // suites above cover the identical contract.
    const moduleName = "bullmq";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let bullmq: any;
    try {
      bullmq = await import(moduleName);
    } catch {
      t.skip("optional bullmq driver not installed in this environment");
      return;
    }

    const redisUrl = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
    const parsed = new URL(redisUrl);
    const connection = {
      host: parsed.hostname,
      port: Number.parseInt(parsed.port || "6379", 10),
      maxRetriesPerRequest: null,
    };

    const probe = new bullmq.Queue("dispatch-probe", { connection });
    try {
      await probe.client.ping();
    } catch {
      await probe.close().catch(() => {});
      t.skip("no local Redis listening (start one: docker run -p 6379:6379 redis:7-alpine)");
      return;
    }
    await probe.close().catch(() => {});

    const suffix = process.pid;
    const redisQueue = await createDispatchQueue({
      backend: "redis",
      redisUrl,
      queueName: `dispatch-test-${suffix}`,
    });
    const components = await buildDispatcher(
      {
        ...config,
        dispatch: { ...dispatchDefaults, queueBackend: "redis", redisUrl },
      },
      {
        client: mockClient([{ number: 10, title: "Fix login" }]),
        store: new InMemoryDispatchStore(),
        queue: redisQueue,
        launcher: new StubEcsTaskLauncher(),
        log: () => {},
      },
    );

    try {
      const exit = await runDispatchCycle(components);
      assert.equal(exit, 0);
      const recent = await components.store.listRecent(1);
      assert.equal(recent[0]?.state, "succeeded");
      const stats = await components.queue.stats();
      assert.equal(stats.waiting, 0);
      assert.equal(stats.completed, 1);
    } finally {
      await components.queue.close().catch(() => {});
    }
  });
});
