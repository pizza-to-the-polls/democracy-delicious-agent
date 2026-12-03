# Runbook — Dead-Man Alarm Test-Fire (issue #35)

**Goal:** prove the paging path end to end — dispatcher heartbeat stops →
CloudWatch alarm fires → SNS → Slack pager Lambda → notification lands in
**#agent-inbox** within minutes.

**Safety:** this drill deliberately stops a dev dispatcher. Never run it
against production outside an agreed maintenance window; if the alarm
fires for real at the same time, the drill pages the same channel.

## The wiring under test

```
dispatcher (npm run dispatch)
  └─ puts Dispatch/DispatcherHeartbeat = 1 once per poll cycle
       └─ CloudWatch alarm cloud-dispatch-dead-man
            (Dispatch/DispatcherHeartbeat SampleCount < 1,
             one 5-minute period, missing data = breaching)
                 └─ SNS topic dispatch-dead-man
                      └─ Lambda cloud-dispatch-dead-man-slack
                           └─ Slack incoming webhook
                                (secret: ptp/prod/dispatch/slack-webhook-url)
                                     └─ #agent-inbox
```

## Prerequisites

- AWS CLI configured for the dispatch account, `jq` installed.
- The Slack webhook secret `ptp/prod/dispatch/slack-webhook-url` has been
  populated (human-gated deploy). If the Lambda's logs say the secret has
  no value, populate it first — the pager deliberately never crashes on a
  half-configured secret; it logs and waits for the retry.
- A dev dispatcher that is currently alive and heartbeating.

## Procedure A — stop a real dev dispatcher (preferred once #48 ships)

1. Note the start time: `date -u +%Y-%m-%dT%H:%M:%SZ`.
2. Stop the dev dispatcher (ECS: stop the dispatcher task; local dev:
   Ctrl-C the `npm run dispatch` process).
3. Within ~5 minutes the alarm should enter ALARM state:
   ```bash
   aws cloudwatch describe-alarms --alarm-names cloud-dispatch-dead-man \
     --query 'MetricAlarms[0].StateValue,StateUpdatedTimestamp' --output text
   ```
4. Check the pager ran:
   ```bash
   aws logs tail /dispatch/dead-man-slack --since 15m --follow
   ```
   Expect `posted cloud-dispatch-dead-man (ALARM) to #agent-inbox`.
5. Confirm the notification appeared in **#agent-inbox**. Record the
   timestamp in the PR (issue #35 requires the timestamp pasted there).
6. Restart the dispatcher. Within one evaluation period the alarm returns
   to OK; a second `#agent-inbox` message (✅) confirms recovery.

## Procedure B — synthetic heartbeat (no dispatcher available)

The alarm is a custom metric, so it can be exercised without a dispatcher:

1. Emit a single heartbeat, then stop emitting:
   ```bash
   aws cloudwatch put-metric-data --namespace Dispatch \
     --metric-name DispatcherHeartbeat --value 1
   ```
2. Emit nothing further. Within ~5–10 minutes the alarm breaches (missing
   data counts as a breach), SNS fires, and the pager posts to
   #agent-inbox. Verify as in Procedure A steps 3–5.
3. To re-arm, either emit heartbeats again or set the alarm to OK:
   ```bash
   aws cloudwatch set-alarm-state --alarm-name cloud-dispatch-dead-man \
     --state-reason "drill cleanup" --state-value OK
   ```

## Expected timings

| Step | Expected latency |
| --- | --- |
| Heartbeat silence → alarm ALARM | ≤ 5 min metric period + ~1–2 min alarm evaluation |
| Alarm → SNS → Lambda → Slack | seconds |
| Total silence → #agent-inbox message | **~5–7 minutes** |

## If nothing pages

- Alarm state still OK? The dispatcher (or Procedure B's emit) may still
  be writing heartbeats — verify with
  `aws cloudwatch get-metric-statistics` for `Dispatch/DispatcherHeartbeat`.
- Alarm ALARM but no Lambda invocation? Check the SNS subscription exists
  and the Lambda's IAM role (`cloud-dispatch-dead-man-slack-role`) can
  read the secret (its policy is scoped to exactly that secret ARN).
- Lambda invoked but no Slack message? Tail `/dispatch/dead-man-slack`:
  an empty-secret error means the human-gated deploy step is missing;
  an HTTP 4xx from Slack means the stored webhook URL is stale.
