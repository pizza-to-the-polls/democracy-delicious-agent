/**
 * Queue port + adapters (issue #34).
 *
 * The dispatcher programs against `DispatchQueue`; two adapters exist:
 *
 *  - `InProcessQueue` — the default. No services required; keeps the queue
 *    semantics (dedupe by jobId, reserve/ack, stats) exercisable in tests
 *    and usable for a single-process local `npm run dispatch`.
 *  - `RedisDispatchQueue` — BullMQ on Redis (#49 data plane), selected with
 *    `dispatch.queueBackend: redis`. bullmq/ioredis are *optional* runtime
 *    dependencies: they load lazily via dynamic import so the package stays
 *    installable without them and fails with an actionable message if a
 *    redis backend is configured but the driver is missing.
 */

import type { DispatchJobData } from "./job.js";
import { DISPATCH_QUEUE_NAME } from "./job.js";

export interface DispatchQueueStats {
  /** Jobs enqueued but not yet reserved by a worker. */
  waiting: number;
  /** Reserved, currently executing. */
  active: number;
  completed: number;
  failed: number;
  readonly backend: "memory" | "redis";
}

/** A reserved job; `done` acknowledges completion (or failure) to the queue. */
export interface ReservedDispatchJob {
  readonly id: string;
  readonly data: DispatchJobData;
  done(ok: boolean): void;
}

export interface DispatchQueue {
  /** Which adapter this is ("memory" in-process, "redis" BullMQ). */
  backend: "memory" | "redis";
  /** Enqueue a job. `jobId` dedupes: re-adding a live id resolves without side effects. */
  add(data: DispatchJobData, opts?: { jobId?: string }): Promise<string>;
  /** Reserve the next waiting job, or null when idle (pull-based worker). */
  reserve(): Promise<ReservedDispatchJob | null>;
  stats(): Promise<DispatchQueueStats>;
  close(): Promise<void>;
}

interface Entry {
  id: string;
  data: DispatchJobData;
  reserved: boolean;
  done?: (ok: boolean) => void;
}

// ---------------------------------------------------------------------------
// In-process adapter
// ---------------------------------------------------------------------------

export class InProcessQueue implements DispatchQueue {
  readonly backend = "memory" as const;
  private readonly waiting: Entry[] = [];
  private readonly live = new Map<string, Entry>();
  private completed = 0;
  private failed = 0;
  private closed = false;

  async add(
    data: DispatchJobData,
    opts: { jobId?: string } = {},
  ): Promise<string> {
    if (this.closed) throw new Error("Queue is closed");
    const id = opts.jobId ?? `${data.repository}-${data.issueNumber}`;
    if (this.live.has(id)) return id; // dedupe — matches BullMQ jobId behavior
    const entry: Entry = { id, data, reserved: false };
    this.live.set(id, entry);
    this.waiting.push(entry);
    return id;
  }

  async reserve(): Promise<ReservedDispatchJob | null> {
    if (this.closed) return null;
    const entry = this.waiting.shift();
    if (!entry) return null;
    entry.reserved = true;
    return {
      id: entry.id,
      data: entry.data,
      done: (ok: boolean) => {
        if (!entry.done) {
          entry.done = () => {};
          this.live.delete(entry.id);
          if (ok) this.completed++;
          else this.failed++;
        }
      },
    };
  }

  async stats(): Promise<DispatchQueueStats> {
    let active = 0;
    for (const entry of this.live.values()) {
      if (entry.reserved) active++;
    }
    return {
      waiting: this.waiting.length,
      active,
      completed: this.completed,
      failed: this.failed,
      backend: this.backend,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.waiting.length = 0;
    this.live.clear();
  }
}

// ---------------------------------------------------------------------------
// BullMQ adapter (lazy, optional dependency)
// ---------------------------------------------------------------------------

export interface QueueBackendConfig {
  backend: "memory" | "redis";
  redisUrl?: string;
  queueName?: string;
}

class RedisDispatchQueue implements DispatchQueue {
  readonly backend = "redis" as const;
  // Populated via lazy dynamic import (see factory below). Declared `any`
  // because bullmq ships no types in this install (optional dependency).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly modules: any;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(modules: any, redisUrl: string, queueName: string) {
    const { Queue, Worker } = modules;
    // Internal channel: BullMQ's push-based Worker feeds a pull-based
    // reserve() so the dispatcher keeps one worker loop for both backends.
    this.queue = new Queue(queueName, { connection: this.connection(redisUrl) });
    this.worker = new Worker(
      queueName,
      (job: any) =>
        new Promise<void>((resolve, reject) => {
          const entry: Entry = {
            id: String(job.id),
            data: job.data as DispatchJobData,
            reserved: true,
          };
          this.internal.push(entry);
          entry.done = (ok: boolean) => (ok ? resolve() : reject(new Error("dispatch failed")));
        }),
      { connection: this.connection(redisUrl) },
    );
  }

  private readonly internal: Entry[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly queue: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly worker: any;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private connection(redisUrl: string): any {
    return { url: redisUrl };
  }

  async add(data: DispatchJobData, opts: { jobId?: string } = {}): Promise<string> {
    // Same opts as the laptop daemon's needs: idempotent job id, no litter.
    await this.queue.add(DISPATCH_QUEUE_NAME, data, {
      jobId: opts.jobId,
      removeOnComplete: true,
      removeOnFail: 100,
    });
    return opts.jobId ?? data.repository;
  }

  async reserve(): Promise<ReservedDispatchJob | null> {
    const entry = this.internal.shift();
    if (!entry) return null;
    return {
      id: entry.id,
      data: entry.data,
      done: (ok: boolean) => entry.done?.(ok),
    };
  }

  async stats(): Promise<DispatchQueueStats> {
    const counts = await this.queue.getJobCounts("waiting", "active", "completed", "failed");
    return {
      waiting: counts.waiting ?? 0,
      active: counts.active ?? 0,
      completed: counts.completed ?? 0,
      failed: counts.failed ?? 0,
      backend: this.backend,
    };
  }

  async close(): Promise<void> {
    await this.worker.close();
    await this.queue.close();
  }
}

/** Build the configured queue adapter. Redis support fails loudly if the optional bullmq/ioredis drivers are not installed. */
export async function createDispatchQueue(
  config: QueueBackendConfig,
): Promise<DispatchQueue> {
  if (config.backend === "memory") return new InProcessQueue();

  const redisUrl = config.redisUrl;
  if (!redisUrl) {
    throw new Error("dispatch.queueBackend=redis requires dispatch.redisUrl");
  }
  const moduleName = "bullmq";
  let modules: unknown;
  try {
    // Variable specifier keeps the import optional at build time (no types
    // or node_modules entry needed) while failing at runtime with context.
    modules = await import(moduleName);
  } catch (err) {
    throw new Error(
      "dispatch.queueBackend=redis requires the optional bullmq + ioredis packages — install them (npm install bullmq ioredis) or use queueBackend: memory.",
      { cause: err },
    );
  }
  return new RedisDispatchQueue(modules, redisUrl, config.queueName ?? DISPATCH_QUEUE_NAME);
}
