/**
 * Cloud dispatcher — the long-lived process behind `npm run dispatch`
 * (issue #34). Replaces the laptop daemon's discovery + spawn with:
 *
 *   poller (shared `agent:ready` discovery)
 *     → Postgres-`dispatches`-driven dedupe (a live row blocks re-enqueue;
 *       in-memory store until the #49 data plane ships — configured
 *       postgresUrl fails closed)
 *     → BullMQ-shaped `dispatch` queue (in-process by default, Redis/BullMQ
 *       via optional drivers, see ./queue.ts)
 *     → per-run worker launches: min(concurrencyCap, backlog) per tick
 *       (ECS RunTask in cloud, local subprocess for dev)
 *
 * The GitHub `agent:ready` label stays the edge-side discovery signal; the
 * `dispatches` row is the dispatch state of record, written only via the
 * state machine module.
 */

import { dispatchDefaults, type AgentConfig } from "../config.js";
import { expandHome, repositoryRoot } from "../config.js";
import { GitHubAppAuth } from "../github/auth.js";
import { GitHubClient } from "../github/client.js";
import {
  DuplicateDispatchError,
  InMemoryDispatchStore,
  type DispatchStore,
} from "./store.js";
import { createDispatchQueue, type DispatchQueue } from "./queue.js";
import { IssuePoller } from "./poller.js";
import { DispatchEnqueuer } from "./enqueuer.js";
import {
  DispatchConsumer,
  EcsRunTaskLauncher,
  LocalWorkerLauncher,
  type EcsTaskLauncher,
} from "./consumer.js";
import { DispatchWorker } from "./worker.js";
import { startQueueBoard, type QueueBoardHandle } from "./board.js";
import { DEFAULT_CONCURRENCY_CAP } from "./autoscaler.js";
import type { IssueDiscoveryClient } from "./discovery.js";

/** The agent's own repo is never dispatched to itself (run.ts convention). */
export const SELF_REPOSITORY = "pizza-to-the-polls/democracy-delicious-agent";

/** One declared election freeze window (ISO-8601 UTC datetimes). */
export interface FreezeWindow {
  label?: string;
  start: string;
  end: string;
}

/** Election freeze-window policy configuration (issue #35). */
export interface FreezeWindowConfig {
  enabled: boolean;
  /** Mutable to stay assignable to the Zod-inferred dispatch config shape. */
  windows: FreezeWindow[];
}

const FROZEN_DEFAULT: FreezeWindowConfig = { enabled: false, windows: [] };

/**
 * Returns the freeze reason when an election freeze window encloses the
 * current time, or null when dispatching may proceed. Fail-open on disabled
 * config and on declared-but-empty window lists: an enabled flag with no
 * windows freezes nothing (a config mistake must not silently halt the
 * fleet); malformed window dates are ignored rather than crashing the
 * dispatcher — the freeze is a policy lever, never a new failure mode.
 */
export function isInFreezeWindow(dispatchConfig: ResolvedDispatchConfig): string | null {
  const freezeWindow = dispatchConfig.freezeWindow ?? FROZEN_DEFAULT;
  if (!freezeWindow.enabled) return null;
  const now = Date.now();
  for (const window of freezeWindow.windows ?? []) {
    const start = new Date(window.start).getTime();
    const end = new Date(window.end).getTime();
    if (Number.isNaN(start) || Number.isNaN(end)) continue;
    if (now >= start && now < end) {
      return `Freeze window active: ${window.label ?? "unnamed"} (${window.start} — ${window.end})`;
    }
  }
  return null;
}

/** Normalized dispatch configuration (schema defaults applied). */
export interface ResolvedDispatchConfig {
  queueBackend: "memory" | "redis";
  redisUrl: string;
  queueName: string;
  concurrencyCap: number;
  pollIntervalSeconds: number;
  bullBoardEnabled: boolean;
  bullBoardPort: number;
  postgresUrl?: string;
  freezeWindow: FreezeWindowConfig;
  ecs?: NonNullable<AgentConfig["dispatch"]>["ecs"];
}

export function resolveDispatchConfig(config: AgentConfig): ResolvedDispatchConfig {
  const dispatch = config.dispatch ?? dispatchDefaults;
  return {
    queueBackend: dispatch.queueBackend ?? "memory",
    redisUrl: dispatch.redisUrl ?? "redis://localhost:6379",
    queueName: dispatch.queueName ?? "dispatch",
    concurrencyCap: dispatch.concurrencyCap ?? DEFAULT_CONCURRENCY_CAP,
    pollIntervalSeconds: dispatch.pollIntervalSeconds ?? 60,
    bullBoardEnabled: dispatch.bullBoardEnabled ?? false,
    bullBoardPort: dispatch.bullBoardPort ?? 4190,
    postgresUrl: dispatch.postgresUrl,
    freezeWindow: dispatch.freezeWindow ?? FROZEN_DEFAULT,
    ecs: dispatch.ecs,
  };
}

export interface DispatchOptions {
  /** Run one poll/consume cycle then exit. */
  once?: boolean;
  /** Discover only — no store rows, no enqueue, no worker launches. */
  dryRun?: boolean;
  /** Overrides dispatch.pollIntervalSeconds. */
  pollSeconds?: number;
}

export interface DispatchDeps {
  client?: IssueDiscoveryClient;
  store?: DispatchStore;
  queue?: DispatchQueue;
  launcher?: EcsTaskLauncher;
  log?: (message: string) => void;
}

export interface DispatcherComponents {
  dispatchConfig: ResolvedDispatchConfig;
  repositories: readonly string[];
  store: DispatchStore;
  queue: DispatchQueue;
  poller: IssuePoller;
  enqueuer: DispatchEnqueuer;
  consumer: DispatchConsumer;
  worker: DispatchWorker;
  log: (message: string) => void;
}

function defaultClient(config: AgentConfig): IssueDiscoveryClient {
  const keyPath = expandHome(config.paths.githubPrivateKey);
  const auth = new GitHubAppAuth(
    config.github.appId,
    config.github.installationId,
    keyPath,
  );
  return new GitHubClient(auth);
}

function defaultLauncher(dispatchConfig: ResolvedDispatchConfig): EcsTaskLauncher {
  const ecs = dispatchConfig.ecs;
  if (ecs) {
    return new EcsRunTaskLauncher({
      cluster: ecs.cluster,
      taskDefinition: ecs.taskDefinition, // #48 placeholder: per-job-class defs + roles
      containerName: ecs.containerName,
      launchType: ecs.launchType,
      subnets: ecs.subnets,
      securityGroups: ecs.securityGroups,
      awsRegion: ecs.awsRegion,
    });
  }
  return new LocalWorkerLauncher({ cwd: repositoryRoot() });
}

/** Wire the full dispatcher from config + optional test deps. */
export async function buildDispatcher(
  config: AgentConfig,
  deps: DispatchDeps = {},
): Promise<DispatcherComponents> {
  const dispatchConfig = resolveDispatchConfig(config);
  const log = deps.log ?? ((message: string) => console.log(message));

  // Fail closed: no Postgres adapter yet (#49 data plane) — refuse to run
  // with a configured URL rather than silently losing dispatch state.
  if (dispatchConfig.postgresUrl) {
    throw new Error(
      "dispatch.postgresUrl is set, but the Postgres dispatch store ships with the " +
        "#49 data plane. Remove it (the in-memory store runs per-process) or wait " +
        "for the data plane — refusing to start rather than silently losing state.",
    );
  }

  const store = deps.store ?? new InMemoryDispatchStore();
  const queue =
    deps.queue ??
    (await createDispatchQueue({
      backend: dispatchConfig.queueBackend,
      redisUrl: dispatchConfig.redisUrl,
      queueName: dispatchConfig.queueName,
    }));
  const client = deps.client ?? defaultClient(config);
  const repositories = config.github.repositories.filter((repo) => repo !== SELF_REPOSITORY);

  const poller = new IssuePoller({ client, store, repositories, log });
  const enqueuer = new DispatchEnqueuer(queue);
  const launcher = deps.launcher ?? defaultLauncher(dispatchConfig);
  const consumer = new DispatchConsumer({ store, launcher, log });
  const worker = new DispatchWorker({
    queue,
    consumer,
    concurrencyCap: dispatchConfig.concurrencyCap,
    getBacklog: () => store.getBacklog(),
    log,
  });

  return {
    dispatchConfig,
    repositories,
    store,
    queue,
    poller,
    enqueuer,
    consumer,
    worker,
    log,
  };
}

export interface DispatchCycleOptions {
  dryRun?: boolean;
}

/**
 * One dispatch cycle: discover → dedupe/create → enqueue → consume.
 * Returns 0 on success, 1 when any phase failed (the loop keeps going).
 */
export async function runDispatchCycle(
  components: DispatcherComponents,
  options: DispatchCycleOptions = {},
): Promise<number> {
  try {
    // ---- Election freeze-window policy (issue #35) -----------------------
    // Halts the whole cycle (including dry runs) while a declared window is
    // active. The process keeps looping so the dispatcher heartbeat metric
    // keeps flowing — the dead-man alarm (#35) must not page on a freeze.
    const freezeReason = isInFreezeWindow(components.dispatchConfig);
    if (freezeReason !== null) {
      components.log(`Dispatch: frozen — ${freezeReason}. Skipping cycle; heartbeat stays alive.`);
      return 0;
    }

    if (options.dryRun) {
      const candidates = await components.poller.poll();
      for (const candidate of candidates) {
        components.log(
          `Would dispatch: ${candidate.repository}#${candidate.issueNumber} — ${candidate.title}` +
            ` (integration branch: ${candidate.integrationBranch})`,
        );
      }
      return 0;
    }

    // ---- Discover + enqueue ---------------------------------------------
    const candidates = await components.poller.poll();
    if (candidates.length === 0) {
      components.log("Dispatch: no dispatchable agent:ready issues.");
    }
    for (const candidate of candidates) {
      try {
        await components.store.create(candidate.repository, candidate.issueNumber);
      } catch (err) {
        if (err instanceof DuplicateDispatchError) {
          components.log(`Dispatch: ${err.message}`);
          continue;
        }
        throw err;
      }
      const jobId = await components.enqueuer.enqueue(candidate);
      await components.store.updateJobId(candidate.repository, candidate.issueNumber, jobId);
      await components.store.updateState(candidate.repository, candidate.issueNumber, "pending");
      components.log(
        `Dispatch: enqueued ${candidate.repository}#${candidate.issueNumber} as job ${jobId}.`,
      );
    }

    // ---- Consume (autoscaled: min(cap, backlog)) --------------------------
    const processed = await components.worker.tick();
    if (processed > 0) {
      components.log(`Dispatch: processed ${processed} job(s).`);
    }
    return 0;
  } catch (err) {
    components.log(
      `Dispatch cycle failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run the dispatcher until `once` or a signal stops it. Returns the process
 * exit code (0 = all cycles clean, 1 = at least one cycle failed).
 */
export async function runDispatch(
  config: AgentConfig,
  options: DispatchOptions = {},
  deps: DispatchDeps = {},
): Promise<number> {
  const components = await buildDispatcher(config, deps);
  const { dispatchConfig } = components;

  let board: QueueBoardHandle | null = null;
  if (dispatchConfig.bullBoardEnabled) {
    board = await startQueueBoard({
      queue: components.queue,
      queueName: dispatchConfig.queueName,
      port: dispatchConfig.bullBoardPort,
    });
    components.log(
      `Queue read model: http://127.0.0.1:${board.port}/admin/queues`,
    );
  }

  let stopping = false;
  const onSignal = (): void => {
    stopping = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let exitCode = 0;
  try {
    do {
      const cycleCode = await runDispatchCycle(components, {
        dryRun: options.dryRun,
      });
      if (cycleCode !== 0) exitCode = cycleCode;

      if (options.once) break;
      const intervalSeconds = options.pollSeconds ?? dispatchConfig.pollIntervalSeconds;
      await sleep(intervalSeconds * 1000);
    } while (!stopping);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await board?.close().catch(() => {});
    await components.queue.close().catch(() => {});
  }
  return exitCode;
}
