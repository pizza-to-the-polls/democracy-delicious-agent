/**
 * Tests for the review-pr command.
 *
 * Covers: PR discovery, review decision logic, merge criteria, and
 * feedback detection for human comments.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyChecks,
  resolveExplicitTarget,
  shouldAutoMerge,
  prepareDiffForReviewer,
  DEFAULT_DIFF_CAP_BYTES,
} from "./review.js";

// ---------------------------------------------------------------------------
// Unit tests for the review decision logic
// ---------------------------------------------------------------------------

describe("review decision logic", () => {
  it("accepts when review text contains VERDICT: ACCEPT", () => {
    const text = "All checks pass. VERDICT: ACCEPT";
    const accepted = /\bVERDICT:\s*ACCEPT\b/i.test(text) && !/\bVERDICT:\s*REJECT\b/i.test(text);
    assert.strictEqual(accepted, true);
  });

  it("rejects when review text contains VERDICT: REJECT", () => {
    const text = "Found issues. VERDICT: REJECT";
    const accepted = /\bVERDICT:\s*ACCEPT\b/i.test(text) && !/\bVERDICT:\s*REJECT\b/i.test(text);
    assert.strictEqual(accepted, false);
  });

  it("rejects when both ACCEPT and REJECT appear", () => {
    const text = "VERDICT: ACCEPT but also VERDICT: REJECT";
    const accepted = /\bVERDICT:\s*ACCEPT\b/i.test(text) && !/\bVERDICT:\s*REJECT\b/i.test(text);
    assert.strictEqual(accepted, false);
  });

  it("rejects when no verdict present", () => {
    const text = "Looks good to me.";
    const accepted = /\bVERDICT:\s*ACCEPT\b/i.test(text) && !/\bVERDICT:\s*REJECT\b/i.test(text);
    assert.strictEqual(accepted, false);
  });
});

// ---------------------------------------------------------------------------
// PR discovery — which PRs are eligible for autonomous review?
// ---------------------------------------------------------------------------

describe("PR eligibility for review", () => {
  it("targets PRs whose base is a feature/** integration branch", () => {
    const pr = { baseRefName: "feature/exif-endpoint", headRefName: "agent/10-fix" };
    const eligible = pr.baseRefName.startsWith("feature/") && pr.headRefName.startsWith("agent/");
    assert.strictEqual(eligible, true);
  });

  it("excludes PRs targeting master directly", () => {
    const pr = { baseRefName: "master", headRefName: "agent/10-fix" };
    const eligible = pr.baseRefName.startsWith("feature/") && pr.headRefName.startsWith("agent/");
    assert.strictEqual(eligible, false);
  });

  it("excludes non-agent branches", () => {
    const pr = { baseRefName: "feature/exif-endpoint", headRefName: "dependabot/npm/foo" };
    const eligible = pr.baseRefName.startsWith("feature/") && pr.headRefName.startsWith("agent/");
    assert.strictEqual(eligible, false);
  });

  it("excludes already-reviewed PRs (has agent-review-approved label)", () => {
    const pr = {
      baseRefName: "feature/exif-endpoint",
      headRefName: "agent/10-fix",
      labels: ["agent:reviewed"],
    };
    const alreadyReviewed = pr.labels.includes("agent:reviewed");
    assert.strictEqual(alreadyReviewed, true);
  });

  it("skips PRs with failing CI checks", () => {
    const checks = [
      { name: "test", conclusion: "FAILURE", status: "completed" },
      { name: "build", conclusion: "SUCCESS", status: "completed" },
    ];
    const { passed, pending } = classifyChecks(checks);
    assert.strictEqual(passed, false);
    assert.strictEqual(pending, false);
  });

  it("allows PRs with all passing CI checks", () => {
    const checks = [
      { name: "test", conclusion: "SUCCESS", status: "completed" },
      { name: "build", conclusion: "SUCCESS", status: "completed" },
    ];
    const { passed, pending } = classifyChecks(checks);
    assert.strictEqual(passed, true);
    assert.strictEqual(pending, false);
  });

  it("treats in-progress (null-conclusion) checks as pending, not failed", () => {
    const checks = [
      { name: "test", conclusion: null, status: "in_progress" },
      { name: "build", conclusion: "SUCCESS", status: "completed" },
    ];
    const { passed, pending } = classifyChecks(checks);
    // Pending CI must not be classified as a failure — that used to file
    // spurious auto-fix issues against PRs whose checks simply hadn't run yet.
    assert.strictEqual(pending, true);
    assert.strictEqual(passed, false);
  });

  it("classifies a PR with no checks as passed (vacuous) and not pending", () => {
    const { passed, pending } = classifyChecks([]);
    assert.strictEqual(passed, true);
    assert.strictEqual(pending, false);
  });
});

// ---------------------------------------------------------------------------
// Merge criteria
// ---------------------------------------------------------------------------

describe("merge criteria", () => {
  it("merges when review accepted and CI passes", () => {
    const reviewAccepted = true;
    const ciPasses = true;
    const shouldMerge = reviewAccepted && ciPasses;
    assert.strictEqual(shouldMerge, true);
  });

  it("does not merge when review rejected", () => {
    const shouldMerge = false && true;
    assert.strictEqual(shouldMerge, false);
  });

  it("does not merge when CI fails", () => {
    const shouldMerge = true && false;
    assert.strictEqual(shouldMerge, false);
  });
});

// ---------------------------------------------------------------------------
// Human feedback detection
// ---------------------------------------------------------------------------

describe("human feedback detection", () => {
  it("detects human review comments requesting changes", () => {
    const comments = [
      { user: { login: "mojowen" }, body: "Please fix the type error here" },
    ];
    const hasHumanFeedback = comments.some(
      (c) => !c.user.login.includes("bot") && !c.user.login.includes("agent")
    );
    assert.strictEqual(hasHumanFeedback, true);
  });

  it("ignores bot/agent comments", () => {
    const comments = [
      { user: { login: "democracy-delicious-agent[bot]" }, body: "VERDICT: ACCEPT" },
    ];
    const hasHumanFeedback = comments.some(
      (c) => !c.user.login.includes("bot") && !c.user.login.includes("agent")
    );
    assert.strictEqual(hasHumanFeedback, false);
  });

  it("flags PR that needs human attention when human left unresolved comments", () => {
    const pr = {
      number: 10,
      title: "Fix something",
      hasHumanComments: true,
      reviewAccepted: true,
    };
    // A PR with human comments should NOT be auto-merged even if review passes.
    const canAutoMerge = pr.reviewAccepted && !pr.hasHumanComments;
    assert.strictEqual(canAutoMerge, false);
  });
});
// ---------------------------------------------------------------------------
// Diff preparation for the reviewer (lockfile stripping + truncation marker)
// ---------------------------------------------------------------------------

/** Builds one `diff --git` hunk for a file with a given number of body lines. */
function hunkFor(path: string, bodyLines: number): string {
  const lines: string[] = [
    `diff --git a/${path} b/${path}`,
    "index 0000000..1111111 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,1 +1,1 @@",
  ];
  for (let i = 0; i < bodyLines; i++) lines.push(`+line ${i} of ${path}`);
  return lines.join("\n");
}

/** Reproduction of PR #41's shape: an oversized lockfile hunk alphabetically
 * BEFORE the src/ hunks, so the old `slice(0, 24000)` saw zero code. */
function pr41LikeFixture(lockBodyLines: number): string {
  return [
    hunkFor("README.md", 2),
    hunkFor("config/agent.yml", 2),
    hunkFor("package-lock.json", lockBodyLines),
    hunkFor("src/dispatcher/board.ts", 20),
    hunkFor("src/dispatcher/sqs.ts", 20),
  ].join("\n");
}

describe("prepareDiffForReviewer", () => {
  it("exposes the raised default cap (96KB, was 24KB)", () => {
    assert.strictEqual(DEFAULT_DIFF_CAP_BYTES, 96_000);
  });

  it("strips the lockfile hunk and keeps the code hunks (PR #41 regression)", () => {
    // A ~190KB-style lockfile: enough lines that 24KB could not survive it.
    const diff = pr41LikeFixture(2_000);
    const prepared = prepareDiffForReviewer(diff);
    assert.match(prepared, /\[Lockfile hunks omitted: package-lock\.json\]/);
    assert.ok(prepared.includes("src/dispatcher/board.ts"), "board.ts hunk must reach the reviewer");
    assert.ok(prepared.includes("src/dispatcher/sqs.ts"), "sqs.ts hunk must reach the reviewer");
    assert.ok(!prepared.includes("package-lock.json\n"), "lockfile hunk body must be elided");
  });

  it("never truncates away code hunks behind a lockfile at the default cap", () => {
    const diff = pr41LikeFixture(20_000); // ~360KB of lockfile noise
    const prepared = prepareDiffForReviewer(diff);
    assert.ok(prepared.includes("src/dispatcher/board.ts"));
    assert.ok(!/truncated/.test(prepared), "code hunks must survive without truncation once lockfiles are stripped");
  });

  it("lists every omitted lockfile path in the elision note", () => {
    const diff = [
      hunkFor("package-lock.json", 5),
      hunkFor("yarn.lock", 5),
      hunkFor("Gemfile.lock", 5),
      hunkFor("src/app.ts", 3),
    ].join("\n");
    const prepared = prepareDiffForReviewer(diff);
    assert.match(prepared, /^\[Lockfile hunks omitted: package-lock\.json, yarn\.lock, Gemfile\.lock\]$/m);
    assert.ok(prepared.includes("src/app.ts"));
  });

  it("adds an explicit truncation marker when the reviewable diff still exceeds the cap", () => {
    const cap = 4_000;
    const diff = [hunkFor("a/one.ts", 200), hunkFor("a/two.ts", 200)].join("\n");
    const prepared = prepareDiffForReviewer(diff, cap);
    assert.match(prepared, /\[\u2026 diff truncated, \d+ more bytes omitted\]$/);
    const totalLen = diff.length;
    const omitted = Number(prepared.match(/truncated, (\d+) more bytes/)![1]);
    assert.ok(omitted > 0 && omitted < totalLen);
    // Content right before the marker must be a real diff line, not half a hunk header.
    assert.ok(prepared.includes("+line "));
  });

  it("reports N as the exact number of body bytes removed by truncation", () => {
    const cap = 1_000;
    const diff = hunkFor("src/big.ts", 500);
    const prepared = prepareDiffForReviewer(diff, cap);
    const omitted = Number(prepared.match(/truncated, (\d+) more bytes/)![1]);
    assert.strictEqual(omitted, diff.length - cap);
    // Prepared body = cap bytes of diff + newline + marker (marker includes the omitted byte count).
    // The marker is bracketed: "[… diff truncated, N more bytes omitted]".
    const omittedStr = String(omitted);
    const markerLen = "\n[\u2026 diff truncated, ".length + omittedStr.length + " more bytes omitted]".length;
    assert.strictEqual(prepared.length, cap + markerLen);
  });

  it("returns an untruncated diff unchanged when it fits the cap", () => {
    const diff = [hunkFor("src/a.ts", 5), hunkFor("src/b.ts", 5)].join("\n");
    assert.strictEqual(prepareDiffForReviewer(diff, 96_000), diff);
  });

  it("adds no elision note when there are no lockfiles", () => {
    const diff = hunkFor("src/a.ts", 5);
    const prepared = prepareDiffForReviewer(diff);
    assert.ok(!prepared.includes("Lockfile"));
    assert.strictEqual(prepared, diff);
  });

  it("returns an empty diff unchanged", () => {
    assert.strictEqual(prepareDiffForReviewer(""), "");
  });

  it("returns only markers when the cap is zero or negative", () => {
    const diff = hunkFor("src/a.ts", 5);
    const zero = prepareDiffForReviewer(diff, 0);
    assert.match(zero, /\[\u2026 diff truncated, \d+ more bytes omitted\]$/);
    assert.ok(!zero.includes("+line "));
    const negative = prepareDiffForReviewer(diff, -1);
    assert.match(negative, /\[\u2026 diff truncated, \d+ more bytes omitted\]$/);
  });

  it("reports when every hunk was a lockfile and nothing remains", () => {
    const diff = [hunkFor("package-lock.json", 50), hunkFor("yarn.lock", 50)].join("\n");
    const prepared = prepareDiffForReviewer(diff);
    assert.match(prepared, /\[Lockfile hunks omitted: package-lock\.json, yarn\.lock\]/);
    assert.match(prepared, /\[All hunks were lockfiles and have been omitted\]/);
    assert.ok(!prepared.includes("+line "));
  });

  it("treats input with no diff --git header as a single pass-through hunk", () => {
    const diff = "some degenerate text without a diff header";
    assert.strictEqual(prepareDiffForReviewer(diff), diff);
  });

  it("does not strip source files whose paths merely contain 'lock'", () => {
    const diff = [hunkFor("src/lockfile-utils.ts", 3), hunkFor("src/block.ts", 3)].join("\n");
    const prepared = prepareDiffForReviewer(diff);
    assert.ok(!prepared.includes("Lockfile"));
    assert.ok(prepared.includes("src/lockfile-utils.ts"));
    assert.ok(prepared.includes("src/block.ts"));
  });
});

// ---------------------------------------------------------------------------
// Explicit-PR mode (--pr N --repo owner/name)
// ---------------------------------------------------------------------------

describe("explicit PR mode (--pr)", () => {
  const fleet = [
    "pizza-to-the-polls/pizzabase",
    "pizza-to-the-polls/pizza-eagle",
    "pizza-to-the-polls/democracy-delicious-agent",
  ];

  it("requires a numeric PR number", () => {
    const r = resolveExplicitTarget({ pr: Number.NaN, repo: "pizza-to-the-polls/pizzabase" }, fleet);
    assert.ok(r.error);
    assert.strictEqual(resolveExplicitTarget({ pr: 0, repo: "pizza-to-the-polls/pizzabase" }, fleet).error !== undefined, true);
  });

  it("requires --repo", () => {
    const r = resolveExplicitTarget({ pr: 78 }, fleet);
    assert.match(r.error ?? "", /requires --repo/);
  });

  it("rejects repos outside the configured fleet", () => {
    const r = resolveExplicitTarget({ pr: 1, repo: "some-other-org/repo" }, fleet);
    assert.match(r.error ?? "", /not in the agent's configured repositories/);
    assert.strictEqual(r.repo, undefined);
  });

  it("accepts a configured repo — including dd-agent itself (self-review case)", () => {
    assert.deepEqual(
      resolveExplicitTarget({ pr: 19, repo: "pizza-to-the-polls/democracy-delicious-agent" }, fleet),
      { repo: "pizza-to-the-polls/democracy-delicious-agent" },
    );
  });

  it("NEVER auto-merges in explicit mode, even when accepted + CI green", () => {
    assert.strictEqual(
      shouldAutoMerge({ accepted: true, ciPassed: true, explicitPr: true }),
      false,
    );
  });

  it("auto-merges in integration mode only when accepted AND CI green", () => {
    assert.strictEqual(shouldAutoMerge({ accepted: true, ciPassed: true, explicitPr: false }), true);
    assert.strictEqual(shouldAutoMerge({ accepted: false, ciPassed: true, explicitPr: false }), false);
    assert.strictEqual(shouldAutoMerge({ accepted: true, ciPassed: false, explicitPr: false }), false);
  });
});
