/**
 * Queue consumer + per-run worker launcher (issue #34, #48 placeholder).
 *
 * The consumer is the BullMQ worker function: for each `dispatch` job it
 * moves the `dispatches` row pending → running → succeeded/failed through
 * the state machine module and launches one worker per job.
 *
 * `EcsTaskLauncher` is the port; three adapters exist:
 *
 *  - `StubEcsTaskLauncher` — in-process stub for tests and dry-runs; the
 *    "task" is a promise that resolves (or rejects) after an optional delay.
 *  - `LocalWorkerLauncher` — local dev: spawns `node --import tsx
 *    src/cli.ts work …` as the per-run worker process.
 *  - `EcsRunTaskLauncher` — cloud (#48/#52): AWS SDK `RunTask` of a per-run
 *    Fargate task; loaded lazily so the SDK stays optional at runtime. The
 *    task definition/role selection is a #48 placeholder (one task def for
 *    all runs today, per-job-class later).
 */

import { spawn } from "node:child_process";
import { repositoryRoot } from "../config.js";
import type { DispatchJobData } from "./job.js";
import type { DispatchStore } from "./store.js";

/** A job as the consumer sees it (BullMQ-shaped; the in-process queue matches). */
export interface DispatchJob {
  readonly id: string;
  readonly data: DispatchJobData;
}

export interface EcsLaunchRequest {
  repository: string;
  issueNumber: number;
  integrationBranch: string;
  /** Queue job id, for task naming/traceability. */
  jobId: string;
}

/**
 * One launched worker run. `taskId` identifies it (ECS task ARN, local PID
 * tag, …); `completed` resolves when the run finishes successfully and
 * rejects on failure — the launcher owns waiting, the consumer owns state.
 */
export interface EcsRunHandle {
  taskId: string;
  completed: Promise<void>;
}

export interface EcsTaskLauncher {
  launch(request: EcsLaunchRequest): Promise<EcsRunHandle>;
}

// ---------------------------------------------------------------------------
// Consumer
// ---------------------------------------------------------------------------

export interface DispatchConsumerDeps {
  store: DispatchStore;
  launcher: EcsTaskLauncher;
  log?: (message: string) => void;
}

export class DispatchConsumer {
  private readonly log: (message: string) => void;

  constructor(private readonly deps: DispatchConsumerDeps) {
    this.log = deps.log ?? ((message) => console.log(message));
  }

  /**
   * Process one dispatch job. Transitions: pending → running → succeeded,
   * or pending → running → failed (then rethrows so the queue records the
   * failure). Skips silently when there is no `pending` row — a terminal or
   * missing row means the dispatch was cancelled/superseded between enqueue
   * and consume.
   */
  async process(job: DispatchJob): Promise<void> {
    const { repository, issueNumber } = job.data;

    const record = await this.deps.store.findActive(repository, issueNumber);
    if (!record || record.state !== "pending") {
      this.log(
        `Skipping dispatch ${job.id} — no pending row for ${repository}#${issueNumber}` +
          ` (state: ${record?.state ?? "none"}).`,
      );
      return;
    }

    // Outside the try: a failure here is a state conflict, not a run failure.
    await this.deps.store.updateState(repository, issueNumber, "running");

    try {
      const run = await this.deps.launcher.launch({
        repository,
        issueNumber,
        integrationBranch: job.data.integrationBranch,
        jobId: job.id,
      });
      await this.deps.store.updateEcsTask(repository, issueNumber, run.taskId);
      await run.completed;
      await this.deps.store.updateState(repository, issueNumber, "succeeded");
      this.log(
        `Dispatch ${job.id} succeeded — ${repository}#${issueNumber} (task ${run.taskId}).`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log(`Dispatch ${job.id} failed — ${repository}#${issueNumber}: ${message}`);
      try {
        await this.deps.store.updateState(repository, issueNumber, "failed", message);
      } catch (stateError) {
        this.log(
          `Could not record failure for ${repository}#${issueNumber}: ` +
            `${stateError instanceof Error ? stateError.message : String(stateError)}`,
        );
      }
      // Rethrow so the queue marks the job failed (and can retry/discard).
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Stub launcher (tests / dry-runs)
// ---------------------------------------------------------------------------

export interface StubLauncherOptions {
  /** Issue numbers whose runs fail. */
  failIssues?: ReadonlySet<number>;
  /** Simulated run duration in ms (default: instant). */
  delayMs?: number;
  taskIdPrefix?: string;
}

/** In-process launcher: records requests; "runs" resolve after `delayMs`. */
export class StubEcsTaskLauncher implements EcsTaskLauncher {
  readonly launched: EcsLaunchRequest[] = [];

  constructor(private readonly options: StubLauncherOptions = {}) {}

  async launch(request: EcsLaunchRequest): Promise<EcsRunHandle> {
    this.launched.push(request);
    const taskId = `${this.options.taskIdPrefix ?? "stub-task"}-${request.issueNumber}`;
    const fail = this.options.failIssues?.has(request.issueNumber) ?? false;
    const delayMs = this.options.delayMs ?? 0;
    const completed = (async () => {
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      if (fail) {
        throw new Error(
          `stub run failed for ${request.repository}#${request.issueNumber}`,
        );
      }
    })();
    return { taskId, completed };
  }
}

// ---------------------------------------------------------------------------
// Local worker launcher (local `npm run dispatch`)
// ---------------------------------------------------------------------------

/**
 * Per-run local worker: spawns the standard `work` pipeline as its own
 * process (`node --import tsx src/cli.ts work …`). Exit code 0 resolves the
 * run; anything else rejects it. This is the laptop-friendly stand-in for
 * the Fargate RunTask launcher.
 */
export class LocalWorkerLauncher implements EcsTaskLauncher {
  constructor(
    private readonly options: {
      /** CLI argument list after `node --import tsx`. Override for tests. */
      args?: string[];
      cwd?: string;
    } = {},
  ) {}

  launch(request: EcsLaunchRequest): Promise<EcsRunHandle> {
    const args = this.options.args ?? [
      "src/cli.ts",
      "work",
      "--repo",
      request.repository,
      "--issue",
      String(request.issueNumber),
      "--integration-branch",
      request.integrationBranch,
    ];
    const child = spawn(process.execPath, ["--import", "tsx", ...args], {
      cwd: this.options.cwd ?? repositoryRoot(),
      stdio: "inherit",
    });
    const taskId = `local-${child.pid ?? 0}-${request.issueNumber}`;
    const completed = new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code === 0) resolve();
        else {
          reject(
            new Error(
              `local worker for ${request.repository}#${request.issueNumber} exited with code ${code}`,
            ),
          );
        }
      });
    });
    return Promise.resolve({ taskId, completed });
  }
}

// ---------------------------------------------------------------------------
// ECS RunTask launcher (cloud — #48/#52; lazy AWS SDK)
// ---------------------------------------------------------------------------

export interface EcsRunTaskConfig {
  cluster: string;
  /** Placeholder for #48's per-job-class task definitions/roles. */
  taskDefinition: string;
  containerName?: string;
  launchType: "FARGATE" | "EC2";
  subnets: string[];
  securityGroups: string[];
  awsRegion: string;
  /** Poll interval + cap for completion watching. */
  pollIntervalMs?: number;
  maxPolls?: number;
}

/**
 * Launches one Fargate task per dispatch job via `RunTask` and watches it to
 * completion. The AWS SDK is loaded lazily (dynamic import) so it stays an
 * optional runtime dependency; configuring `dispatch.ecs` without the SDK
 * installed fails with an actionable message.
 */
export class EcsRunTaskLauncher implements EcsTaskLauncher {
  constructor(private readonly config: EcsRunTaskConfig) {}

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async launch(request: EcsLaunchRequest): Promise<EcsRunHandle> {
    const moduleName = "@aws-sdk/client-ecs";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let mod: any;
    try {
      mod = await import(moduleName);
    } catch (err) {
      throw new Error(
        "dispatch.ecs is configured but @aws-sdk/client-ecs is not installed — " +
          "install it (npm install @aws-sdk/client-ecs) to launch ECS workers.",
        { cause: err },
      );
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ecs = new mod.ECSClient({ region: this.config.awsRegion });
    const result = await ecs.send(
      new mod.RunTaskCommand({
        cluster: this.config.cluster,
        taskDefinition: this.config.taskDefinition,
        launchType: this.config.launchType,
        overrides: {
          containerOverrides: [
            {
              name: this.config.containerName,
              environment: [
                { name: "DISPATCH_REPOSITORY", value: request.repository },
                { name: "DISPATCH_ISSUE_NUMBER", value: String(request.issueNumber) },
                { name: "DISPATCH_INTEGRATION_BRANCH", value: request.integrationBranch },
                { name: "DISPATCH_JOB_ID", value: request.jobId },
              ],
            },
          ],
        },
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets: this.config.subnets,
            securityGroups: this.config.securityGroups,
            assignPublicIp: "ENABLED",
          },
        },
      }),
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const task = result.tasks?.[0] as any | undefined;
    if (!task) {
      const reasons = (result.failures ?? [])
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((failure: any) => failure.reason ?? failure.arn ?? "unknown")
        .join("; ");
      throw new Error(`ECS RunTask returned no task: ${reasons || "no failures reported"}`);
    }
    const taskId = String(task.taskArn ?? task.taskId ?? "unknown-task");
    return { taskId, completed: this.waitForStop(mod, ecs, taskId) };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private waitForStop(mod: any, ecs: any, taskId: string): Promise<void> {
    const intervalMs = this.config.pollIntervalMs ?? 15_000;
    const maxPolls = this.config.maxPolls ?? 360; // ~90 minutes at 15s
    return new Promise<void>((resolve, reject) => {
      let polls = 0;
      const poll = async () => {
        try {
          const result = await ecs.send(
            new mod.DescribeTasksCommand({ cluster: this.config.cluster, tasks: [taskId] }),
          );
          const task = result.tasks?.[0];
          if (!task) throw new Error(`ECS task ${taskId} not found while polling`);
          if (task.lastStatus !== "STOPPED") {
            if (++polls >= maxPolls) {
              reject(new Error(`ECS task ${taskId} did not stop after ${polls} polls`));
              return;
            }
            setTimeout(() => void poll(), intervalMs);
            return;
          }
          const failed = task.stopCode === "Failed" ||
            (task.containers ?? []).some(
              (container: { exitCode?: number | null }) =>
                typeof container.exitCode === "number" && container.exitCode !== 0,
            );
          if (failed) {
            reject(new Error(`ECS task ${taskId} failed: ${task.stopCode ?? "nonzero exit"}`));
          } else {
            resolve();
          }
        } catch (err) {
          reject(err);
        }
      };
      void poll();
    });
  }
}
