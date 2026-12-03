/**
 * Dead-man alarm handler (issue #35): CloudWatch alarm → SNS topic → this
 * Lambda → Slack incoming webhook (#agent-inbox).
 *
 * Design notes:
 * - The Slack webhook URL lives in Secrets Manager under
 *   `ptp/prod/dispatch/slack-webhook-url` (ARN passed via the
 *   SLACK_WEBHOOK_SECRET_ARN env var). It is populated by the human-gated
 *   deploy and NEVER appears in code, environment files, or stack outputs.
 * - Zero bundled dependencies: the AWS SDK for JavaScript v3
 *   (`@aws-sdk/client-secrets-manager`) ships inside the nodejs20.x Lambda
 *   runtime, and `fetch` is a Node 18+ global.
 * - Never throws: a paging path that crashes on its own misconfiguration is
 *   worthless. Any failure is logged and swallowed; CloudWatch alarms retry
 *   SNS deliveries, and the alarm re-fires while the heartbeat stays lost.
 */

const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");

const secrets = new SecretsManagerClient({});

/**
 * SNS message payloads from CloudWatch alarms are JSON strings
 * ("Trigger": {...}), but manual test publishes are plain text — accept both.
 */
function parseNotification(message) {
  try {
    const parsed = JSON.parse(message);
    if (parsed && typeof parsed === "object" && parsed.Trigger) {
      const trigger = parsed.Trigger;
      return {
        alarmName: parsed.AlarmName || "unknown",
        state: parsed.NewStateValue || "UNKNOWN",
        reason: parsed.NewStateReason || "(no reason provided)",
        metric: `${trigger.Namespace || "?"}/${trigger.MetricName || "?"}`,
      };
    }
  } catch {
    // Plain-text message (e.g. a manual test publish) — fall through.
  }
  return { alarmName: "manual", state: "TEST", reason: String(message), metric: "n/a" };
}

function slackPayload(notification) {
  const emoji = notification.state === "ALARM" ? ":rotating_light:" : ":white_check_mark:";
  const text =
    `${emoji} *cloud-dispatch dead-man* — \`${notification.alarmName}\` is ${notification.state}\n` +
    `metric: ${notification.metric}\n` +
    `reason: ${notification.reason}`;
  return JSON.stringify({ channel: "#agent-inbox", text });
}

async function readWebhookUrl() {
  const secretArn = process.env.SLACK_WEBHOOK_SECRET_ARN;
  if (!secretArn) {
    throw new Error("SLACK_WEBHOOK_SECRET_ARN env var is not set — Lambda misconfigured");
  }
  const response = await secrets.send(new GetSecretValueCommand({ SecretId: secretArn }));
  const value = response.SecretString;
  if (!value) {
    throw new Error(`secret ${secretArn} has no value yet — populate it during the human-gated deploy`);
  }
  return value;
}

exports.handler = async (event) => {
  const message = event && typeof event.Records?.[0]?.Sns?.Message === "string"
    ? event.Records[0].Sns.Message
    : JSON.stringify(event ?? {});
  const notification = parseNotification(message);

  let webhookUrl;
  try {
    webhookUrl = await readWebhookUrl();
  } catch (err) {
    console.error(`dead-man-slack: cannot read Slack webhook secret: ${err?.message ?? err}`);
    // Swallow: the SNS subscription retries, and re-reading a half-populated
    // secret later is strictly better than crashing the paging path.
    return;
  }

  try {
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: slackPayload(notification),
    });
    if (!response.ok) {
      console.error(`dead-man-slack: Slack POST failed with HTTP ${response.status}`);
    } else {
      console.log(`dead-man-slack: posted ${notification.alarmName} (${notification.state}) to #agent-inbox`);
    }
  } catch (err) {
    console.error(`dead-man-slack: Slack POST threw: ${err?.message ?? err}`);
  }
};
