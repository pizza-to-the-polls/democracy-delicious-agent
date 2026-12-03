import { z } from "zod";

/**
 * Contract for the result a dispatch worker emits after running a job
 * (see ./dispatch-job.ts). Written as JSON to stdout (or a known path) so
 * the queue consumer can record the outcome without parsing worker logs.
 *
 * Status semantics:
 * - `ok`      — the full pipeline ran and a PR was created.
 * - `skipped` — the pipeline completed without producing a PR (dry run,
 *               or ended in `needs-repair`); retrying without changes is safe.
 * - `failed`  — the pipeline aborted with an error; `summary` carries the
 *               message. `spendUsd` may be incomplete (0 when the failure
 *               happened before any model spend was recorded).
 */
export const WorkTimingsSchema = z
  .object({
    totalMs: z.number().nonnegative(),
    planMs: z.number().nonnegative().optional(),
    implementMs: z.number().nonnegative().optional(),
    checkMs: z.number().nonnegative().optional(),
    reviewMs: z.number().nonnegative().optional(),
    pushMs: z.number().nonnegative().optional(),
  })
  .strict();

export type WorkTimings = z.infer<typeof WorkTimingsSchema>;

export const DispatchResultSchema = z
  .object({
    status: z.enum(["ok", "failed", "skipped"]),
    pr: z.number().int().positive().optional(),
    prUrl: z.string().url().optional(),
    summary: z.string().min(1),
    spendUsd: z.number().nonnegative(),
    timings: WorkTimingsSchema,
  })
  .strict()
  .superRefine((result, context) => {
    if ((result.pr === undefined) !== (result.prUrl === undefined)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pr"],
        message: "pr and prUrl must be provided together",
      });
    }
  });

export type DispatchResult = z.infer<typeof DispatchResultSchema>;

/** Stable wire format for the queue consumer (pretty-printed JSON). */
export function serializeDispatchResult(result: DispatchResult): string {
  return JSON.stringify(result, null, 2);
}
