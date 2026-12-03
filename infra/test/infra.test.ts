import assert from "node:assert/strict";
import test from "node:test";
import { App, type Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { DISPATCH_REGION, InfraStack } from "../lib/infra-stack.js";

/**
 * Synthesizes a fresh stack per test. No credentials and no network: CDK
 * assertion templates are the standard offline unit-test surface.
 */
function synthStack(): Template {
  const app = new App();
  const stack: Stack = new InfraStack(app, "CloudDispatchInfra", {
    env: { region: DISPATCH_REGION },
  });
  return Template.fromStack(stack);
}

/** Flattens a policy statement's Action/Resource into a string array. */
function asArray(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

function policyStatements(template: Template): Record<string, unknown>[] {
  // Roles carry their inline policies (inlinePolicies) under
  // Properties.Policies[*].PolicyDocument.Statement — the stack attaches
  // them to AWS::IAM::Role resources, not separate AWS::IAM::Policy ones.
  const roles = template.findResources("AWS::IAM::Role");
  const statements: Record<string, unknown>[] = [];
  for (const role of Object.values(roles)) {
    const policies = (
      role as {
        Properties?: { Policies?: Array<{ PolicyDocument?: { Statement?: unknown } }> };
      }
    ).Properties?.Policies;
    if (!Array.isArray(policies)) continue;
    for (const policy of policies) {
      const doc = policy?.PolicyDocument?.Statement;
      if (Array.isArray(doc)) statements.push(...(doc as Record<string, unknown>[]));
      else if (doc !== undefined) statements.push(doc as Record<string, unknown>);
    }
  }
  return statements;
}

test("creates the cloud-dispatch Fargate ECS cluster", () => {
  const template = synthStack();
  template.hasResource("AWS::ECS::Cluster", {
    Properties: Match.objectLike({
      // No CapacityProviders asserted: CDK only emits them when a service
      // registers a capacity-provider strategy; workers launch via RunTask
      // with explicit launchType FARGATE, which needs none.
      ClusterName: "cloud-dispatch",
    }),
  });
});

test("creates an immutable, scan-on-push ECR repository", () => {
  const template = synthStack();
  template.hasResource("AWS::ECR::Repository", {
    Properties: Match.objectLike({
      RepositoryName: "cloud-dispatch",
      ImageTagMutability: "IMMUTABLE",
      ImageScanningConfiguration: { ScanOnPush: true },
    }),
  });
});

test("creates a VPC with only private isolated subnets and no NAT", () => {
  const template = synthStack();

  template.hasResource("AWS::EC2::VPC", {
    Properties: Match.objectLike({
      CidrBlock: "10.42.0.0/16",
      EnableDnsHostnames: true,
      EnableDnsSupport: true,
    }),
  });

  const subnets = template.findResources("AWS::EC2::Subnet");
  const subnetList = Object.values(subnets);
  assert.ok(subnetList.length >= 2, "expected subnets in at least two AZs");
  for (const subnet of subnetList) {
    const props = (subnet as { Properties?: Record<string, unknown> }).Properties ?? {};
    assert.notEqual(
      props["MapPublicIpOnLaunch"],
      true,
      "public-addressable subnets are forbidden in the dispatch VPC",
    );
  }

  assert.equal(Object.keys(template.findResources("AWS::EC2::NatGateway")).length, 0);

  // No route may point at an internet gateway or NAT gateway — isolated means
  // isolated: only VPC-endpoint traffic leaves the subnets.
  for (const route of Object.values(template.findResources("AWS::EC2::Route"))) {
    const props = JSON.stringify(route);
    assert.doesNotMatch(props, /"(NatGatewayId|GatewayId)"/);
  }
});

test("creates interface VPC endpoints for ECR, Secrets Manager, and CloudWatch Logs", () => {
  const template = synthStack();

  const endpoints = template.findResources("AWS::EC2::VPCEndpoint");
  assert.equal(Object.keys(endpoints).length, 4, "expected exactly four interface endpoints");

  const serialized = JSON.stringify(endpoints);
  for (const service of ["ecr.api", "ecr.dkr", "secretsmanager", "logs"]) {
    assert.ok(
      serialized.includes(`com.amazonaws.${DISPATCH_REGION}.${service}`),
      `missing VPC endpoint for ${service}`,
    );
  }
  for (const endpoint of Object.values(endpoints)) {
    const props = (endpoint as { Properties?: Record<string, unknown> }).Properties ?? {};
    assert.equal(props["VpcEndpointType"], "Interface");
  }
});

test("creates the task execution role, task role, and worker placeholder role", () => {
  const template = synthStack();

  for (const roleName of [
    "cloud-dispatch-execution-role",
    "cloud-dispatch-task-role",
    "cloud-dispatch-worker-role",
  ]) {
    template.hasResource("AWS::IAM::Role", {
      Properties: Match.objectLike({ RoleName: roleName }),
    });
  }

  const roles = JSON.stringify(template.findResources("AWS::IAM::Role"));
  assert.ok(
    roles.includes("ecs-tasks.amazonaws.com"),
    "dispatch roles must be assumable by the ECS tasks service",
  );
});

test("IAM policies contain no wildcard actions, and wildcard resources only for ECR auth tokens", () => {
  const template = synthStack();

  const statements = policyStatements(template);
  assert.ok(statements.length > 0, "expected at least one inline policy statement");

  for (const statement of statements) {
    const actions = asArray(statement["Action"]);
    assert.ok(
      !actions.includes("*"),
      `wildcard action is forbidden: ${JSON.stringify(statement)}`,
    );

    const resources = asArray(statement["Resource"]);
    if (resources.includes("*")) {
      // Sole documented exception: ecr:GetAuthorizationToken does not support
      // resource-level permissions. Anything else must be scoped.
      assert.deepEqual(
        [...actions].sort(),
        ["ecr:GetAuthorizationToken"],
        `Resource "*" is only allowed for ecr:GetAuthorizationToken, got: ${JSON.stringify(statement)}`,
      );
    }
  }
});

test("task role reads only dispatch-prefixed secrets", () => {
  const template = synthStack();

  const statements = policyStatements(template).filter((statement) =>
    asArray(statement["Action"]).includes("secretsmanager:GetSecretValue"),
  );
  assert.equal(statements.length, 1, "exactly one secrets-read statement expected");

  const resources = asArray(statements[0]!["Resource"]);
  assert.equal(resources.length, 1, "secrets access must be scoped to a single ARN pattern");
  const serialized = JSON.stringify(statements[0]);
  assert.ok(serialized.includes("secretsmanager"), "secrets scope must be a Secrets Manager ARN");
  assert.ok(
    serialized.includes("ptp/prod/dispatch/*"),
    "secrets scope must be the ptp/prod/dispatch/* prefix",
  );
  assert.ok(serialized.includes("secret:"), "secrets scope must target secret resources");
});

test("task role ECR pull is scoped to the cloud-dispatch repository", () => {
  const template = synthStack();

  const repoLogicalIds = Object.keys(template.findResources("AWS::ECR::Repository"));
  assert.equal(repoLogicalIds.length, 1);

  const statements = policyStatements(template).filter((statement) =>
    asArray(statement["Action"]).some((action) => action.startsWith("ecr:") && action !== "ecr:GetAuthorizationToken"),
  );
  assert.ok(statements.length >= 1, "expected an ECR pull statement on the task role");

  const serialized = JSON.stringify(statements);
  assert.ok(
    serialized.includes(`"${repoLogicalIds[0]}"`),
    "ECR pull actions must reference the cloud-dispatch repository resource",
  );
});

test("task role log write is scoped to the two dispatch log groups", () => {
  const template = synthStack();

  const statements = policyStatements(template).filter((statement) =>
    asArray(statement["Action"]).includes("logs:PutLogEvents"),
  );
  assert.equal(statements.length, 1, "exactly one log-write statement expected");

  // Raw resource refs (NOT asArray — it stringifies objects); GetAtt ARN
  // references resolve back to their AWS::Logs::LogGroup to assert the
  // LogGroupName, not the token.
  const rawResources = (statements[0]!["Resource"] as unknown[]) ?? [];
  assert.ok(Array.isArray(rawResources), "log-write resources must be an array");
  assert.equal(rawResources.length, 2, "log writes must not reach any other log group");

  const logGroups = template.findResources("AWS::Logs::LogGroup");
  const scopedNames = rawResources.map((ref) => {
    const logicalId = (ref as { "Fn::GetAtt"?: string[] })["Fn::GetAtt"]?.[0];
    assert.ok(logicalId, "log-write resource must be a GetAtt ARN on a LogGroup");
    const group = logGroups[logicalId] as { Properties?: { LogGroupName?: string } } | undefined;
    assert.ok(group, `log-write resource ${logicalId} must be an AWS::Logs::LogGroup`);
    return group.Properties?.LogGroupName;
  }).sort();
  assert.deepEqual(scopedNames, ["/dispatch/dispatcher", "/dispatch/worker"]);
});

test("creates /dispatch/worker and /dispatch/dispatcher log groups with 30-day retention", () => {
  const template = synthStack();

  const logGroups = template.findResources("AWS::Logs::LogGroup");
  const byName = new Map(
    Object.values(logGroups).map(
      (lg): [string | undefined, string | number | undefined] => [
        (lg as { Properties?: { LogGroupName?: string } }).Properties?.LogGroupName,
        (lg as { Properties?: { RetentionInDays?: number | string } }).Properties?.RetentionInDays,
      ],
    ),
  );

  for (const name of ["/dispatch/worker", "/dispatch/dispatcher"]) {
    assert.ok(byName.has(name), `missing log group ${name}`);
    assert.equal(String(byName.get(name)), "30", `${name} must use 30-day retention`);
  }
  assert.equal(byName.size, 2, "no additional log groups expected in the skeleton");
});

test("publishes the dispatch VPC ID as an SSM parameter", () => {
  const template = synthStack();
  template.hasResource("AWS::SSM::Parameter", {
    Properties: Match.objectLike({
      Name: "/ptp/infra/cloud-dispatch/vpc-id",
      Type: "String",
    }),
  });
});
