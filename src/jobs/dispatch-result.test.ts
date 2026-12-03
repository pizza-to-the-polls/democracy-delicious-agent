/**
 * Tests for the DispatchResult queue contract (cloud dispatch epic).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { ZodError } from "zod";
import {
  DispatchResultSchema,
  WorkTimingsSchema,
  serializeDispatchResult,
  type DispatchResult,
} from "./dispatch-result.js";
import { Random } from "./arbitraries.js";

const validResult: DispatchResult = {
  status: "ok",
  pr: 42,
  prUrl: "https://github.com/pizza-to-the-polls/democracy-delicious-agent/pull/42",
  summary: "Created PR implementing issue #33",
  spendUsd: 0.123456,
  timings: { totalMs: 90_000, planMs: 30_000, implementMs: 20_000, checkMs: 25_000, reviewMs: 10_000, pushMs: 5_000 },
};

function generateResult(rnd: Random): DispatchResult {
  const withPr = rnd.bool();
  const status = rnd.pick(["ok", "failed", "skipped"] as const);
  return {
    status,
    ...(withPr && status === "ok"
      ? { pr: rnd.integer(1, 100_000), prUrl: `https://github.com/owner/${rnd.chars(6)}/pull/${rnd.integer(1, 9999)}` }
      : {}),
    summary: `${rnd.chars(10)}: ${rnd.chars(20)}`,
    spendUsd: rnd.nonNegative(10_000) / 100,
    timings: {
      totalMs: rnd.nonNegative(3_600_000),
      ...(rnd.bool() ? { planMs: rnd.nonNegative(600_000) } : {}),
      ...(rnd.bool() ? { implementMs: rnd.nonNegative(600_000) } : {}),
      ...(rnd.bool() ? { checkMs: rnd.nonNegative(600_000) } : {}),
      ...(rnd.bool() ? { reviewMs: rnd.nonNegative(600_000) } : {}),
      ...(rnd.bool() ? { pushMs: rnd.nonNegative(600_000) } : {}),
    },
  };
}

test("valid result with PR parses and round-trips through JSON", () => {
  const parsed = DispatchResultSchema.parse(JSON.parse(JSON.stringify(validResult)));
  assert.deepStrictEqual(parsed, validResult);
});

test("pr and prUrl are optional together", () => {
  const { pr: _pr, prUrl: _prUrl, ...withoutPr } = validResult;
  const parsed = DispatchResultSchema.parse(withoutPr);
  assert.equal(parsed.pr, undefined);
  assert.equal(parsed.prUrl, undefined);
});

test("pr without prUrl is rejected (and vice versa)", () => {
  const { prUrl: _prUrl, ...prOnly } = validResult;
  assert.throws(() => DispatchResultSchema.parse(prOnly), ZodError);
  const { pr: _pr, ...urlOnly } = validResult;
  assert.throws(() => DispatchResultSchema.parse(urlOnly), ZodError);
});

test("status must be one of ok|failed|skipped", () => {
  assert.throws(() => DispatchResultSchema.parse({ ...validResult, status: "partial" }), ZodError);
});

test("empty summary is rejected", () => {
  assert.throws(() => DispatchResultSchema.parse({ ...validResult, summary: "" }), ZodError);
});

test("negative spendUsd is rejected", () => {
  assert.throws(() => DispatchResultSchema.parse({ ...validResult, spendUsd: -0.01 }), ZodError);
});

test("negative timings are rejected", () => {
  assert.throws(() => DispatchResultSchema.parse({ ...validResult, timings: { ...validResult.timings, totalMs: -1 } }), ZodError);
  assert.throws(() => WorkTimingsSchema.parse({ totalMs: 0, planMs: -5 }), ZodError);
});

test("timings require totalMs", () => {
  assert.throws(() => WorkTimingsSchema.parse({ planMs: 5 }), ZodError);
});

test("unknown fields are rejected (strict schema)", () => {
  assert.throws(() => DispatchResultSchema.parse({ ...validResult, notes: "extra" }), ZodError);
  assert.throws(() => WorkTimingsSchema.parse({ totalMs: 1, wallClock: true }), ZodError);
});

test("serializeDispatchResult emits re-parsable pretty JSON", () => {
  const serialized = serializeDispatchResult(validResult);
  assert.deepEqual(JSON.parse(serialized), validResult);
  assert.match(serialized, /\n/); // pretty-printed
});

test("PBT: generated valid results parse and round-trip", () => {
  const rnd = new Random(0xfeeb1e00);
  for (let i = 0; i < 200; i += 1) {
    const result = generateResult(rnd);
    const roundTripped = DispatchResultSchema.parse(JSON.parse(JSON.stringify(result)));
    assert.deepStrictEqual(roundTripped, result, `iteration ${i}: ${JSON.stringify(result)}`);
  }
});

test("PBT: generated results with an injected unknown field are rejected", () => {
  const rnd = new Random(0xdeadbeef);
  for (let i = 0; i < 100; i += 1) {
    const result = generateResult(rnd);
    const [key, value] = rnd.unknownField();
    assert.throws(
      () => DispatchResultSchema.parse({ ...result, [key]: value }),
      ZodError,
      `iteration ${i}: unknown key ${key}`,
    );
  }
});

test("PBT: generated results missing a required field are rejected", () => {
  const rnd = new Random(0xc0ffee);
  const required: Array<keyof DispatchResult> = ["status", "summary", "spendUsd", "timings"];
  for (let i = 0; i < 100; i += 1) {
    const result = generateResult(rnd);
    const key = rnd.pick(required);
    const { [key]: _omitted, ...partial } = result;
    assert.throws(
      () => DispatchResultSchema.parse(partial),
      ZodError,
      `iteration ${i}: missing ${key}`,
    );
  }
});
