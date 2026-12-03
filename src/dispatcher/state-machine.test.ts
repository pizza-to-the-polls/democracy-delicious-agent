/**
 * Property-based tests for the dispatch state machine (§3.9).
 *
 * Properties are stated as design rules, not examples: no skipped states,
 * no terminal resurrection, exhaustive transition legality. They use the
 * fast-check-shaped harness in ./pbt.ts (see its header for the swap plan).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ACTIVE_STATES,
  DISPATCH_STATES,
  IllegalTransitionError,
  TERMINAL_STATES,
  canTransition,
  transition,
  type DispatchState,
} from "./state-machine.js";
import { assert as pbtAssert, int, oneOf, property } from "./pbt.js";

const anyState = oneOf<DispatchState>(...DISPATCH_STATES);

// All 36 (state → target) pairs, precomputed, for exhaustive properties.
const ALL_PAIRS: Array<[DispatchState, DispatchState]> = DISPATCH_STATES.flatMap(
  (from) => DISPATCH_STATES.map((to) => [from, to] as [DispatchState, DispatchState]),
);

describe("dispatch state machine — properties", () => {
  it("P1: no state transitions to itself (no self-loops)", () => {
    pbtAssert(
      property([anyState], (s) => {
        assert.equal(canTransition(s, s), false);
        assert.throws(() => transition(s, s), IllegalTransitionError);
      }),
      { numRuns: 100 },
    );
  });

  it("P2: terminal states have no outgoing transitions", () => {
    pbtAssert(
      property([oneOf<DispatchState>(...TERMINAL_STATES), anyState], (from, to) => {
        assert.equal(canTransition(from, to), false);
        assert.throws(() => transition(from, to), IllegalTransitionError);
      }),
      { numRuns: 100 },
    );
  });

  it("P3: every declared legal transition applies cleanly and returns the target", () => {
    pbtAssert(
      property([int(0, ALL_PAIRS.length - 1)], (index) => {
        const [from, to] = ALL_PAIRS[index]!;
        if (!canTransition(from, to)) return; // only exercised where legal
        assert.equal(transition(from, to), to);
        // P2 already covers terminality exhaustively; P3 is only "legal
        // transitions apply cleanly and return the target" (the earlier
        // `notEqual(has(to), false)` line wrongly demanded every legal
        // target be terminal — discovered → pending is legal and not).
        return true;
      }),
      { numRuns: 100 },
    );
  });

  it("P4: canTransition is the exact legality oracle (no illegal transition applies)", () => {
    pbtAssert(
      property([int(0, ALL_PAIRS.length - 1)], (index) => {
        const [from, to] = ALL_PAIRS[index]!;
        if (canTransition(from, to)) {
          assert.equal(transition(from, to), to);
        } else {
          assert.throws(() => transition(from, to), IllegalTransitionError);
        }
        return true;
      }),
      { numRuns: 100 },
    );
  });

  it("P5: deterministic — same (from, to) always yields the same verdict", () => {
    pbtAssert(
      property([int(0, ALL_PAIRS.length - 1)], (index) => {
        const [from, to] = ALL_PAIRS[index]!;
        const first = canTransition(from, to);
        for (let i = 0; i < 5; i++) {
          assert.equal(canTransition(from, to), first);
        }
        return true;
      }),
      { numRuns: 100 },
    );
  });

  it("P6: no resurrect — completed states (succeeded|failed|cancelled) never reach running", () => {
    pbtAssert(
      property(
        [oneOf<DispatchState>("succeeded", "failed", "cancelled"), anyState],
        (from, to) => {
          assert.equal(canTransition(from, to), false);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("P7: no skipped states — discovered→running and pending→succeeded are illegal", () => {
    pbtAssert(
      property(
        [
          oneOf<DispatchState>("discovered", "pending"),
          oneOf<DispatchState>("running", "succeeded", "failed"),
        ],
        (from, to) => {
          // The only legal pair among these is pending→running.
          if (from === "pending" && to === "running") return true;
          assert.equal(canTransition(from, to), false);
          return true;
        },
      ),
      { numRuns: 100 },
    );
  });

  it("P8: exhaustive coverage — every one of the 6×6 pairs is classified once", () => {
    assert.equal(ALL_PAIRS.length, DISPATCH_STATES.length ** 2);
    const legal = new Set<string>();
    for (const [from, to] of ALL_PAIRS) {
      if (canTransition(from, to)) legal.add(`${from}->${to}`);
    }
    // Exactly the declared transitions, nothing more:
    assert.deepEqual(
      [...legal].sort(),
      [
        "discovered->cancelled",
        "discovered->pending",
        "pending->cancelled",
        "pending->running",
        "running->cancelled",
        "running->failed",
        "running->succeeded",
      ],
    );
    // Every active state has at least one exit; every terminal state has none.
    for (const state of ACTIVE_STATES) {
      assert.equal(
        DISPATCH_STATES.some((to) => canTransition(state, to)),
        true,
        `active state ${state} must have an outgoing transition`,
      );
    }
    for (const state of TERMINAL_STATES) {
      assert.equal(
        DISPATCH_STATES.some((to) => canTransition(state, to)),
        false,
        `terminal state ${state} must have no outgoing transition`,
      );
    }
  });

  it("P9: rejected transitions carry the offending states in the error", () => {
    for (const [from, to] of ALL_PAIRS) {
      if (canTransition(from, to)) continue;
      try {
        transition(from, to);
        assert.fail(`expected IllegalTransitionError for ${from} → ${to}`);
      } catch (err) {
        assert.ok(err instanceof IllegalTransitionError);
        assert.equal(err.from, from);
        assert.equal(err.to, to);
      }
    }
  });
});
