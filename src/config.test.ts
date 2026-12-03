import assert from "node:assert/strict";
import test from "node:test";
import { homedir } from "node:os";
import { expandHome, freezeWindowSchema } from "./config.js";

test("expandHome expands a home-relative path", () => {
  assert.equal(expandHome("~/.config/example"), `${homedir()}/.config/example`);
});

test("expandHome returns the home directory for tilde", () => {
  assert.equal(expandHome("~"), homedir());
});

test("freezeWindowSchema defaults to disabled with no windows", () => {
  assert.deepEqual(freezeWindowSchema.parse({}), { enabled: false, windows: [] });
});

test("freezeWindowSchema accepts a declared UTC window with an optional label", () => {
  const parsed = freezeWindowSchema.parse({
    enabled: true,
    windows: [
      {
        label: "2026 general",
        start: "2026-11-03T00:00:00.000Z",
        end: "2026-11-04T12:00:00.000Z",
      },
    ],
  });
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.windows[0]?.label, "2026 general");
});

test("freezeWindowSchema rejects a window whose start is not before its end", () => {
  assert.throws(() =>
    freezeWindowSchema.parse({
      enabled: true,
      windows: [
        {
          start: "2026-11-04T12:00:00.000Z",
          end: "2026-11-03T00:00:00.000Z",
        },
      ],
    }),
  );
  assert.throws(() =>
    freezeWindowSchema.parse({
      enabled: true,
      windows: [
        {
          start: "2026-11-03T00:00:00.000Z",
          end: "2026-11-03T00:00:00.000Z",
        },
      ],
    }),
  );
});

test("freezeWindowSchema rejects non-ISO window timestamps", () => {
  assert.throws(() =>
    freezeWindowSchema.parse({
      enabled: true,
      windows: [{ start: "Nov 3 2026", end: "Nov 4 2026" }],
    }),
  );
});
