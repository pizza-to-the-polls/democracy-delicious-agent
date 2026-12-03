/**
 * Minimal property-based testing harness.
 *
 * This repo has no external test-dependency budget wired for fast-check yet
 * (it ships with the #49/#52 monorepo baseline, §3.9 "fast-check in CI").
 * To keep the PBT suites green in this repository today, this module exposes
 * the same *semantics* as fast-check's core API (`property` + `assert` over
 * generated integers/enums, deterministic via seed, with integer shrinking
 * toward minimal counterexamples). The properties themselves live in
 * state-machine.test.ts and autoscaler.test.ts and are written so that a
 * later swap to `import fc from "fast-check"` is mechanical:
 *
 *   fc.property(fc.int(0, cap), fc.int(0, backlog), pred)
 *     → fcLike.property(int(0, cap), int(0, backlog), pred)
 *
 * Generator defaults are seeded per-suite so runs are reproducible.
 */

/** Deterministic PRNG (mulberry32). */
export class Rng {
  private state: number;

  constructor(seed: number) {
    // Normalize to 32 bits; 0 seed is fine (golden lambda initial state).
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  }

  /** Uniform integer in [min, max] inclusive. */
  int(min: number, max: number): number {
    if (max < min) throw new RangeError(`int(${min}, ${max}): max < min`);
    const span = max - min + 1;
    return min + Math.floor(this.next() * span);
  }
}

/** An generator of values of type T, with optional shrinking. */
export interface Arbitrary<T> {
  generate(rng: Rng): T;
  /** Candidate "smaller" values to try when a run fails. */
  shrink?(value: T): T[];
}

export function int(min: number, max: number): Arbitrary<number> {
  return {
    generate: (rng) => rng.int(min, max),
    // Bisect toward `min`: the minimal counterexample for a numeric
    // property is almost always at a boundary.
    shrink: (value) => {
      const out: number[] = [];
      let current = value;
      while (current > min) {
        const next = Math.max(min, Math.floor((current + min) / 2));
        if (next >= current) break;
        out.push(next);
        current = next;
      }
      if (value !== min) out.push(min);
      return out;
    },
  };
}

export function constant<T>(value: T): Arbitrary<T> {
  return { generate: () => value };
}

export function oneOf<T>(...values: readonly T[]): Arbitrary<T> {
  return {
    generate: (rng) => values[rng.int(0, values.length - 1)]!,
    shrink: (value) => {
      const index = values.indexOf(value);
      return index > 0 ? [values[0]!] : [];
    },
  };
}

export type Predicate = (...values: unknown[]) => boolean | void;

export interface Property {
  readonly arbitraries: Arbitrary<unknown>[];
  readonly predicate: Predicate;
}

/**
 * Build a property from typed arbitraries. The predicate's parameters are
 * inferred from the arbitraries tuple, so predicates receive real types
 * (e.g. `(cap, backlog) => ...` with `cap: number`) — the same ergonomics as
 * `fc.property(fc.int(...), fc.int(...), (cap, backlog) => ...)`.
 */
export function property<T extends unknown[]>(
  arbitraries: { [K in keyof T]: Arbitrary<T[K]> },
  predicate: (...values: T) => boolean | void,
): Property {
  return { arbitraries, predicate: predicate as Predicate };
}

export interface AssertOptions {
  numRuns?: number;
  seed?: number;
  timeoutMs?: number;
}

/**
 * Run a property `numRuns` times with a deterministic RNG. On failure,
 * shrink integer inputs toward their minimum and throw an Error carrying
 * the minimal counterexample — the same contract as fc.assert.
 */
export function assert(prop: Property, options: AssertOptions = {}): void {
  const numRuns = options.numRuns ?? 100;
  const seed = options.seed ?? 0x5a17;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const started = Date.now();

  const runOnce = (values: unknown[]): { ok: true } | { ok: false; reason: string } => {
    try {
      const result = prop.predicate(...values);
      return result === false
        ? { ok: false, reason: "predicate returned false" }
        : { ok: true };
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const shrinkPath = (
    index: number,
    values: unknown[],
    failReason: string,
  ): { values: unknown[]; reason: string } => {
    let best = values;
    let reason = failReason;
    for (let i = 0; i < values.length; i++) {
      const arb = prop.arbitraries[i];
      if (!arb?.shrink) continue;
      for (const candidate of arb.shrink(best[i]!)) {
        const attempt = [...best];
        attempt[i] = candidate;
        const outcome = runOnce(attempt);
        if (!outcome.ok) {
          best = attempt;
          reason = outcome.reason;
          break;
        }
      }
    }
    return { values: best, reason };
  };

  for (let run = 0; run < numRuns; run++) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`PBT suite exceeded ${timeoutMs}ms after ${run} runs`);
    }
    const rng = new Rng(seed + run);
    const values = prop.arbitraries.map((arb) => arb.generate(rng));
    const outcome = runOnce(values);
    if (!outcome.ok) {
      const shrunk = shrinkPath(0, values, outcome.reason);
      throw new Error(
        `Property failed after ${run + 1} run(s)\n` +
          `counterexample: [${shrunk.values.map((v) => JSON.stringify(v)).join(", ")}]\n` +
          `reason: ${shrunk.reason}`,
      );
    }
  }
}
