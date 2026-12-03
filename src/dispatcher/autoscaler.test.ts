/**
 * Property-based tests for the autoscaler (§3.5, §3.9): workers = min(cap, backlog).
 * Uses the fast-check-shaped harness in ./pbt.ts.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeWorkerCount } from "./autoscaler.js";
import { assert as pbtAssert, int, property } from "./pbt.js";

describe("autoscaler — properties", () => {
  it("P1: result is always non-negative", () => {
    pbtAssert(
      property([int(0, 1000), int(0, 1000)], (cap, backlog) => {
        assert.ok(computeWorkerCount(cap, backlog) >= 0);
        return true;
      }),
      { numRuns: 200 },
    );
  });

  it("P2: never exceeds the cap", () => {
    pbtAssert(
      property([int(0, 1000), int(0, 1000)], (cap, backlog) => {
        assert.ok(computeWorkerCount(cap, backlog) <= cap);
        return true;
      }),
      { numRuns: 200 },
    );
  });

  it("P3: never exceeds the backlog (no idle launch beyond work)", () => {
    pbtAssert(
      property([int(0, 1000), int(0, 1000)], (cap, backlog) => {
        assert.ok(computeWorkerCount(cap, backlog) <= backlog);
        return true;
      }),
      { numRuns: 200 },
    );
  });

  it("P4: zero cap → zero workers, whatever the backlog", () => {
    pbtAssert(
      property([int(0, 100_000)], (backlog) => {
        assert.equal(computeWorkerCount(0, backlog), 0);
        return true;
      }),
      { numRuns: 200 },
    );
  });

  it("P5: empty backlog → zero workers, whatever the cap", () => {
    pbtAssert(
      property([int(0, 100_000)], (cap) => {
        assert.equal(computeWorkerCount(cap, 0), 0);
        return true;
      }),
      { numRuns: 200 },
    );
  });

  it("P6: positive inputs yield at least one worker", () => {
    pbtAssert(
      property([int(1, 1000), int(1, 1000)], (cap, backlog) => {
        assert.ok(computeWorkerCount(cap, backlog) >= 1);
        return true;
      }),
      { numRuns: 200 },
    );
  });

  it("P7: min is commutative — swapping arguments yields the same count", () => {
    pbtAssert(
      property([int(0, 1000), int(0, 1000)], (a, b) => {
        assert.equal(computeWorkerCount(a, b), computeWorkerCount(b, a));
        return true;
      }),
      { numRuns: 200 },
    );
  });

  it("P8: result is exactly min(cap, backlog)", () => {
    pbtAssert(
      property([int(0, 10_000), int(0, 10_000)], (cap, backlog) => {
        assert.equal(computeWorkerCount(cap, backlog), Math.min(cap, backlog));
        return true;
      }),
      { numRuns: 200 },
    );
  });

  it("P9: extreme and boundary values", () => {
    assert.equal(computeWorkerCount(Number.MAX_SAFE_INTEGER, 1), 1);
    assert.equal(computeWorkerCount(1, Number.MAX_SAFE_INTEGER), 1);
    assert.equal(computeWorkerCount(0, 0), 0);
    assert.equal(computeWorkerCount(2, 5), 2);
    assert.equal(computeWorkerCount(5, 2), 2);
  });

  it("P10: fails closed on negative or non-integer metrics", () => {
    assert.throws(() => computeWorkerCount(-1, 0), RangeError);
    assert.throws(() => computeWorkerCount(0, -1), RangeError);
    assert.throws(() => computeWorkerCount(1.5, 0), TypeError);
    assert.throws(() => computeWorkerCount(2, Number.NaN), TypeError);
  });
});
