/**
 * Minimal deterministic property-based testing harness.
 *
 * The dispatch-contract issue asks for property-based tests (fast-check
 * style) on the DispatchJob/DispatchResult validation: generated inputs
 * must round-trip, unknown fields must be rejected, and missing required
 * fields must be rejected. fast-check itself is not a project dependency,
 * so this module implements the same core idea — a seeded PRNG driving
 * input generators so every run explores a reproducible, varied input
 * space — with a tiny in-repo generator. Swapping in fast-check later only
 * requires replacing these generators; the assertions stay unchanged.
 */

const ALPHANUMERIC = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Mulberry32 PRNG: tiny, fast, deterministic for a given seed. */
export class Random {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Uniform integer in [min, max]. */
  integer(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  /** Non-negative integer in [0, max]. */
  nonNegative(max: number): number {
    return this.integer(0, max);
  }

  pick<T>(items: readonly T[]): T {
    return items[this.integer(0, items.length - 1)] as T;
  }

  bool(probability = 0.5): boolean {
    return this.next() < probability;
  }

  /** Alphanumeric string of the given length (may be empty). */
  chars(length: number, alphabet: string = ALPHANUMERIC): string {
    let out = "";
    for (let i = 0; i < length; i += 1) out += this.pick([...alphabet]);
    return out;
  }

  /** Owner/name repository slug with non-empty parts. */
  repoSlug(): string {
    return `${this.chars(this.integer(1, 12))}/${this.chars(this.integer(1, 12))}`;
  }

  /** RFC 3339 timestamp zod's `.datetime({ offset: true })` accepts. */
  isoTimestamp(): string {
    // Up to 2100-01-01; toISOString always emits the Z form.
    return new Date(this.integer(0, 4_102_444_800_000)).toISOString();
  }

  /** An arbitrary key/value pair that is NOT part of any contract. */
  unknownField(): [string, unknown] {
    const key = `${this.chars(this.integer(1, 8))}_${this.integer(0, 9999)}`;
    const value = this.bool()
      ? this.integer(-1000, 1000)
      : this.chars(this.integer(0, 20));
    return [key, value];
  }
}

export { ALPHANUMERIC };
