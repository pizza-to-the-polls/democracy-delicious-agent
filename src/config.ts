import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import yaml from "js-yaml";
import { z } from "zod";
import dotenv from "dotenv";

const thinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

const modelRefSchema = z.object({
  id: z.string().min(1),
  thinking: thinkingLevelSchema,
});

const modelRoleSchema = modelRefSchema.extend({
  // Ordered fallback models tried on transient provider errors (stalls,
  // rate limits). Budget/credit errors never fall back — same key.
  fallbacks: z.array(modelRefSchema).optional(),
});

export const repositoryConfigSchema = z.object({
  nodeVersion: z.string().min(1),
  testDatabasePrefix: z.string().regex(/^[a-zA-Z0-9_]+$/).optional(),
  checks: z.object({
    fix: z.string().min(1).optional(),
    targeted: z.string().min(1).optional(),
    full: z.array(z.string().min(1)).min(1),
  }),
});

/**
 * Election freeze-window policy (issue #35): declared UTC windows during which
 * the dispatcher halts all dispatching (no polling, no enqueue, no worker
 * launches). The windows are ISO-8601 datetimes in UTC; `start` must precede
 * `end`. See docs/freeze-window-policy.md for the operating procedure.
 */
export const freezeWindowSchema = z
  .object({
    // Master switch: flip to false (or delete the section) to resume
    // dispatching without deleting the declared windows.
    enabled: z.boolean().default(false),
    windows: z
      .array(
        z.object({
          label: z.string().min(1).optional(),
          start: z.string().datetime(),
          end: z.string().datetime(),
        }),
      )
      .default([]),
  })
  .superRefine((value, context) => {
    for (const [index, window] of value.windows.entries()) {
      if (new Date(window.start).getTime() >= new Date(window.end).getTime()) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["windows", index],
          message: `window.start (${window.start}) must be before window.end (${window.end})`,
        });
      }
    }
  });

const dispatchConfigSchema = z.object({
  // Queue backend: in-process by default (single-process local dispatch,
  // tests); `redis` selects the BullMQ adapter (optional bullmq/ioredis
  // drivers, loaded lazily — see src/dispatcher/queue.ts).
  queueBackend: z.enum(["memory", "redis"]).default("memory"),
  redisUrl: z.string().min(1).default("redis://localhost:6379"),
  queueName: z.string().min(1).default("dispatch"),
  // Autoscaler cap: workers per tick = min(concurrencyCap, backlog).
  // Default 2 per issue #34 (mirrors limits.globalConcurrency's role).
  concurrencyCap: z.number().int().positive().default(2),
  pollIntervalSeconds: z.number().int().positive().default(60),
  // Local /admin/queues read model (Bull Board mounting rides a later phase).
  bullBoardEnabled: z.boolean().default(false),
  bullBoardPort: z.number().int().positive().default(4190),
  // Fail-closed placeholder: the Postgres dispatches store ships with #49.
  postgresUrl: z.string().min(1).optional(),
  // Election freeze-window policy stub (issue #35): declared windows during
  // which the dispatcher skips every cycle. Defaults to disabled.
  freezeWindow: freezeWindowSchema.default({ enabled: false, windows: [] }),
  // Per-run ECS worker launch (#48 placeholder: one task definition today,
  // per-job-class task defs + roles later). Omit to spawn local workers.
  ecs: z
    .object({
      cluster: z.string().min(1),
      taskDefinition: z.string().min(1),
      containerName: z.string().min(1).optional(),
      launchType: z.enum(["FARGATE", "EC2"]).default("FARGATE"),
      subnets: z.array(z.string().min(1)).min(1),
      securityGroups: z.array(z.string().min(1)).default([]),
      awsRegion: z.string().min(1).default("us-west-2"),
    })
    .optional(),
});

/** Fully-resolved dispatch defaults (tests / DI call sites build on this). */
export const dispatchDefaults: z.infer<typeof dispatchConfigSchema> =
  dispatchConfigSchema.parse({});

const configSchema = z.object({
  github: z.object({
    organization: z.string().min(1),
    appId: z.number().int().positive(),
    installationId: z.number().int().positive(),
    projectNumber: z.number().int().positive(),
    repositories: z.array(z.string().regex(/^[^/]+\/[^/]+$/)).min(1),
  }),
  paths: z.object({
    githubPrivateKey: z.string().min(1),
    environmentFile: z.string().min(1),
    workspace: z.string().min(1),
  }),
  models: z.object({
    planner: modelRoleSchema,
    executor: modelRoleSchema,
    reviewer: modelRoleSchema,
  }),
  repositories: z.record(z.string(), repositoryConfigSchema),
  budget: z.object({
    dailyUsd: z.number().positive(),
    autonomousStopUsd: z.number().positive(),
    absoluteUsd: z.number().positive(),
    warnRemainingUsd: z.number().positive().optional(),
  }),
  notifications: z
    .object({
      // Name of the env var holding a Slack incoming-webhook URL. Optional:
      // unset config/env = silent. The URL value itself never enters config.
      webhookEnv: z.string().min(1),
    })
    .optional(),
  limits: z.object({
    globalConcurrency: z.number().int().positive(),
    issueWallClockMinutes: z.number().int().positive(),
    maxModelTurns: z.number().int().positive(),
    maxTestRuns: z.number().int().positive(),
    maxRepairCycles: z.number().int().nonnegative(),
  }),
  // Cloud dispatch (issue #34). Optional with defaults — existing configs
  // need no changes; see src/dispatcher/.
  dispatch: dispatchConfigSchema.optional(),
}).superRefine((config, context) => {
  if (config.budget.dailyUsd > config.budget.autonomousStopUsd) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["budget", "dailyUsd"],
      message: "dailyUsd must not exceed autonomousStopUsd",
    });
  }
  if (config.budget.autonomousStopUsd > config.budget.absoluteUsd) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["budget", "autonomousStopUsd"],
      message: "autonomousStopUsd must not exceed absoluteUsd",
    });
  }
});

export type AgentConfig = z.infer<typeof configSchema>;

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return resolve(path);
}

export function repositoryRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

export async function loadConfig(configPath?: string): Promise<AgentConfig> {
  const path = configPath ? expandHome(configPath) : resolve(repositoryRoot(), "config/agent.yml");
  const source = await readFile(path, "utf8");
  const parsed = yaml.load(source);
  const config = configSchema.parse(parsed);

  const environmentFile = expandHome(config.paths.environmentFile);
  dotenv.config({ path: environmentFile, override: false, quiet: true });

  return config;
}
