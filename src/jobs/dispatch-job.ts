import { z } from "zod";

/**
 * Contract for a queue-dispatched work job (cloud dispatch epic).
 *
 * Schemas parse at the boundary (§3.9): the dispatcher serializes a job to
 * JSON, the worker validates it before running any pipeline phase, and the
 * worker emits a `DispatchResult` (see ./dispatch-result.ts) on stdout.
 *
 * `jobClass` is an open enum: new job kinds extend the union without
 * breaking workers that only implement `work`.
 */
export const DispatchJobSchema = z
  .object({
    issueNumber: z.number().int().positive(),
    repo: z
      .string()
      .regex(/^[^/]+\/[^/]+$/, "repo must be in owner/name format"),
    jobClass: z.enum(["work"]),
    integrationBranch: z.string().min(1).optional(),
    dispatchedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type DispatchJob = z.infer<typeof DispatchJobSchema>;

/** Validate an untrusted payload (e.g. `JSON.parse` of a job file). Throws ZodError. */
export function parseDispatchJob(input: unknown): DispatchJob {
  return DispatchJobSchema.parse(input);
}
