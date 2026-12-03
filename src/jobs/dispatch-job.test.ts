/**
 * Tests for the DispatchJob queue contract (cloud dispatch epic).
 *
 * Unit tests pin the schema's exact acceptance/rejection behavior; the
 * property-based tests drive generated inputs through the same invariants:
 * valid jobs round-trip, unknown fields are rejected, missing required
 * fields are rejected. Generation is seeded, so failures are reproducible.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { ZodError } from "zod";
import { DispatchJobSchema, parseDispatchJob, type DispatchJob } from "./dispatch-job.js";
import { Random } from "./arbitraries.js";

const validJob: DispatchJob = {
  issueNumber: 33,
  repo: "pizza-to-the-polls/democracy-delicious-agent",
  jobClass: "work",
  integrationBranch: "feature/cloud-dispatch",
  dispatchedAt: "2026-11-20T00:00:00Z",
};

function generateJob(rnd: Random): DispatchJob {
  return {
    issueNumber: rnd.integer(1, 100_000),
    repo: rnd.repoSlug(),
    jobClass: "work",
    // integrationBranch is optional — include it roughly half the time.
    ...(rnd.bool() ? { integrationBranch: `feature/${rnd.chars(8)}` } : {}),
    dispatchedAt: rnd.isoTimestamp(),
  };
}

test("valid job parses and round-trips through JSON", () => {
  const parsed = parseDispatchJob(JSON.parse(JSON.stringify(validJob)));
  assert.deepStrictEqual(parsed, validJob);
});

test("integrationBranch is optional", () => {
  const { integrationBranch: _omitted, ...withoutBranch } = validJob;
  const parsed = parseDispatchJob(withoutBranch);
  assert.equal(parsed.integrationBranch, undefined);
});

test("empty integrationBranch is rejected", () => {
  assert.throws(
    () => parseDispatchJob({ ...validJob, integrationBranch: "" }),
    ZodError,
  );
});

test("repo must be owner/name", () => {
  for (const bad of ["noslash", "too/many/slashes", "/leading", "trailing/", "a//b"]) {
    assert.throws(() => parseDispatchJob({ ...validJob, repo: bad }), ZodError, `repo=${bad}`);
  }
});

test("issueNumber must be a positive integer", () => {
  for (const bad of [0, -1, 1.5, "33", Number.NaN]) {
    assert.throws(
      () => parseDispatchJob({ ...validJob, issueNumber: bad }),
      ZodError,
      `issueNumber=${String(bad)}`,
    );
  }
});

test("jobClass must be a known job kind", () => {
  assert.throws(() => parseDispatchJob({ ...validJob, jobClass: "review" }), ZodError);
  assert.throws(() => parseDispatchJob({ ...validJob, jobClass: undefined }), ZodError);
});

test("dispatchedAt must be an ISO datetime", () => {
  for (const bad of ["yesterday", "2026-11-20", "2026-13-40T00:00:00Z", 12345]) {
    assert.throws(
      () => parseDispatchJob({ ...validJob, dispatchedAt: bad as unknown as string }),
      ZodError,
      `dispatchedAt=${String(bad)}`,
    );
  }
});

test("unknown fields are rejected (strict schema)", () => {
  assert.throws(
    () => parseDispatchJob({ ...validJob, extraField: true }),
    ZodError,
  );
});

test("missing required fields are rejected", () => {
  const required: Array<keyof DispatchJob> = ["issueNumber", "repo", "jobClass", "dispatchedAt"];
  for (const key of required) {
    const { [key]: _omitted, ...partial } = validJob;
    assert.throws(() => parseDispatchJob(partial), ZodError, `missing ${key}`);
  }
});

test("PBT: generated valid jobs parse and round-trip", () => {
  const rnd = new Random(0xddc0de);
  for (let i = 0; i < 200; i += 1) {
    const job = generateJob(rnd);
    const roundTripped = parseDispatchJob(JSON.parse(JSON.stringify(job)));
    assert.deepStrictEqual(roundTripped, job, `iteration ${i}: ${JSON.stringify(job)}`);
  }
});

test("PBT: generated jobs with an injected unknown field are rejected", () => {
  const rnd = new Random(0xfeedface);
  for (let i = 0; i < 100; i += 1) {
    const job = generateJob(rnd);
    const [key, value] = rnd.unknownField();
    assert.throws(
      () => parseDispatchJob({ ...job, [key]: value }),
      ZodError,
      `iteration ${i}: unknown key ${key}`,
    );
  }
});

test("PBT: generated jobs missing any required field are rejected", () => {
  const rnd = new Random(0xba5eba11);
  const required: Array<keyof DispatchJob> = ["issueNumber", "repo", "jobClass", "dispatchedAt"];
  for (let i = 0; i < 100; i += 1) {
    const job = generateJob(rnd);
    const key = rnd.pick(required);
    const { [key]: _omitted, ...partial } = job;
    assert.throws(
      () => parseDispatchJob(partial),
      ZodError,
      `iteration ${i}: missing ${key}`,
    );
  }
});

test("PBT: generated malformed repo slugs are rejected", () => {
  const rnd = new Random(0x5eed);
  for (let i = 0; i < 100; i += 1) {
    const job = generateJob(rnd);
    // Drop a random slash from the slug — at most one remains, and a
    // valid slug needs exactly one separating two non-empty parts.
    const withoutSlash = job.repo.replace("/", "");
    assert.throws(
      () => parseDispatchJob({ ...job, repo: withoutSlash }),
      ZodError,
      `iteration ${i}: repo=${withoutSlash}`,
    );
  }
});
