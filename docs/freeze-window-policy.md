# Election Freeze-Window Policy (issue #35)

The fleet dispatches coding agents autonomously. Around a declared election,
autonomous change is unacceptable risk: a bad deploy, a regression, or an
agent misfire during the highest-stakes days of the year is not recoverable
by "roll back later." This policy defines the mechanism that halts all
dispatching during declared windows — without killing the dispatcher
process (the dead-man alarm from the same issue must not page on a freeze).

## Mechanism

The freeze window is a configuration flag plus a list of UTC time windows.
The dispatcher evaluates it at the top of **every** poll cycle, before
anything else happens.

- Config lives in `config/agent.yml` under `dispatch.freezeWindow`:

  ```yaml
  dispatch:
    freezeWindow:
      enabled: true
      windows:
        - label: 2026 general election
          start: "2026-11-03T00:00:00.000Z"
          end: "2026-11-04T12:00:00.000Z"
  ```

- All times are ISO-8601 in **UTC**. `start` must be strictly before `end`
  (the config schema rejects inverted or degenerate windows).
- While any declared window encloses the current time, the dispatcher skips
  the entire cycle: no issue polling, no enqueue, no worker launches —
  including dry runs. A halt means halt.
- The dispatcher process keeps looping and its heartbeat metric
  (`Dispatch/DispatcherHeartbeat`) keeps flowing, so the dead-man alarm
  does **not** page during a freeze. The fleet is idle by policy, not dead.

## Fail-open semantics

The freeze is a policy lever, never a new failure mode:

- `enabled: false` → nothing freezes, even with windows declared.
- `enabled: true` with an empty window list → nothing freezes (a config
  mistake must not silently halt the fleet).
- A window with malformed dates is ignored rather than crashing the
  dispatcher.

## How to declare a freeze

1. Agree the window with the team (which elections, how many hours before
   polls open, when it is safe to resume).
2. Edit `config/agent.yml` and set the window(s) under
   `dispatch.freezeWindow.windows`, with `enabled: true`.
3. Announce the freeze in `#agent-inbox` (start, end, reason).
4. Commit and deploy the config change **before** the window starts. The
   dispatcher reads config at startup, so the freeze must be deployed
   ahead of time — not live-edited mid-window.
5. After the window ends, set `enabled: false` (or remove the window) and
   deploy again to resume dispatching.

## Manual override

To resume dispatching during a declared window (e.g. an emergency fix that
must ship), set `dispatch.freezeWindow.enabled: false` and redeploy. Do not
edit the window list — keep the declared windows intact for the audit
trail, and re-enable before the next window.

## Rationale (from docs/architecture-review.md)

Agents cannot answer a pager, and the org's entire year compresses into a
few days. The pre-election freeze is one of the explicit ops-baseline
conditions: no deploys N days before an election, and a written policy for
what runs and what does not during the window.
