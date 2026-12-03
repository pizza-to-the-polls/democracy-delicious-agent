import assert from "node:assert/strict";
import test from "node:test";
import { App, type Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import {
  BASTION_SECURITY_GROUP_DESCRIPTION,
  CACHE_SECURITY_GROUP_DESCRIPTION,
  DISPATCH_CACHE_HOST_PARAMETER,
  DISPATCH_CACHE_PORT_PARAMETER,
  DISPATCH_DB_HOST_PARAMETER,
  DISPATCH_DB_NAME_PARAMETER,
  DISPATCH_DB_PORT_PARAMETER,
  DISPATCH_DATABASE_NAME,
  DISPATCH_SECRETS_PREFIX,
  DISPATCHER_SECURITY_GROUP_DESCRIPTION,
  DATABASE_SECURITY_GROUP_DESCRIPTION,
  DEAD_MAN_ALARM_NAME,
  DEAD_MAN_ALARM_PERIOD_MINUTES,
  DEAD_MAN_HEARTBEAT_METRIC_NAME,
  DEAD_MAN_HEARTBEAT_NAMESPACE,
  DEAD_MAN_SNS_TOPIC_NAME,
  DEAD_MAN_SLACK_FUNCTION_NAME,
  GITHUB_ACTIONS_DEPLOY_ROLE_NAME,
  GITHUB_OIDC_ISSUER,
  INFRA_STACK_NAME,
  REDIS_URL_SECRET_ID,
  SLACK_WEBHOOK_URL_SECRET_ID,
  TASK_SECURITY_GROUP_DESCRIPTION,
  InfraStack,
  DISPATCH_REGION,
} from "../lib/infra-stack.js";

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

/** Inline-policy statements of the one role whose RoleName matches. */
function roleStatements(template: Template, roleName: string): Record<string, unknown>[] {
  const roles = template.findResources("AWS::IAM::Role");
  for (const role of Object.values(roles)) {
    const props = role as {
      Properties?: {
        RoleName?: string;
        Policies?: Array<{ PolicyDocument?: { Statement?: unknown } }>;
      };
    };
    if (props.Properties?.RoleName !== roleName) continue;
    const statements: Record<string, unknown>[] = [];
    for (const policy of props.Properties.Policies ?? []) {
      const doc = policy?.PolicyDocument?.Statement;
      if (Array.isArray(doc)) statements.push(...(doc as Record<string, unknown>[]));
      else if (doc !== undefined) statements.push(doc as Record<string, unknown>);
    }
    return statements;
  }
  return [];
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

  // Scoped to the task role: the dead-man Slack pager has its own (narrower)
  // GetSecretValue statement, asserted in the dead-man tests below.
  const statements = roleStatements(template, "cloud-dispatch-task-role").filter((statement) =>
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

  // Scoped to the task role: the dead-man Slack pager writes its own log
  // group (asserted in the dead-man tests below).
  const statements = roleStatements(template, "cloud-dispatch-task-role").filter((statement) =>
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

  // Three known log groups since #35 added the dead-man alarm Lambda's own
  // (ONE_MONTH == 31 days — CDK's ONE_MONTH is a calendar month).
  for (const name of ["/dispatch/worker", "/dispatch/dispatcher"]) {
    assert.ok(byName.has(name), `missing log group ${name}`);
    assert.equal(String(byName.get(name)), "30", `${name} must use 30-day retention`);
  }
  assert.equal(byName.size, 3, "exactly the worker, dispatcher, and dead-man log groups — nothing else");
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

// ---------------------------------------------------------------------------
// #32 data plane: RDS Postgres 16 (dispatch state machine) + ElastiCache Redis
// 7 (BullMQ queue). Synth + assertions only — instance deploy is human-gated.
// ---------------------------------------------------------------------------

interface ResourceShape {
  Properties?: Record<string, unknown>;
}

function resourceProperties(template: Template, resourceType: string): Record<string, unknown>[] {
  return Object.values(template.findResources(resourceType)).map(
    (resource) => (resource as ResourceShape).Properties ?? {},
  );
}

/**
 * Extracts the logical id a CloudFormation reference points at — handles
 * `{Ref: id}`, `{Fn::GetAtt: [id, attr]}`, and plain strings.
 */
function referencedLogicalId(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const ref = (value as { Ref?: unknown })["Ref"];
    if (typeof ref === "string") return ref;
    const getAtt = (value as { "Fn::GetAtt"?: unknown })["Fn::GetAtt"];
    if (Array.isArray(getAtt) && typeof getAtt[0] === "string") return getAtt[0];
  }
  return undefined;
}

function findSecurityGroup(
  template: Template,
  groupDescription: string,
): { logicalId: string; props: Record<string, unknown> } {
  for (const [logicalId, resource] of Object.entries(
    template.findResources("AWS::EC2::SecurityGroup"),
  )) {
    const props = (resource as ResourceShape).Properties ?? {};
    if (props["GroupDescription"] === groupDescription) {
      return { logicalId, props };
    }
  }
  throw new Error(`no security group with description: ${groupDescription}`);
}

/**
 * Ingress rules targeting a security group, whether CDK inlined them into the
 * SG resource or hoisted them into standalone AWS::EC2::SecurityGroupIngress
 * resources.
 */
function ingressRulesFor(template: Template, sgLogicalId: string): Record<string, unknown>[] {
  const rules: Record<string, unknown>[] = [];
  for (const [logicalId, resource] of Object.entries(
    template.findResources("AWS::EC2::SecurityGroup"),
  )) {
    // Inline rules belong to the SG resource that contains them — the
    // target SG's id is the container, never the rule's Source.
    if (logicalId !== sgLogicalId) continue;
    const props = (resource as ResourceShape).Properties ?? {};
    for (const rule of (props["SecurityGroupIngress"] ?? []) as Record<string, unknown>[]) {
      rules.push(rule);
    }
  }
  for (const resource of Object.values(template.findResources("AWS::EC2::SecurityGroupIngress"))) {
    const props = (resource as ResourceShape).Properties ?? {};
    if (referencedLogicalId(props["GroupId"]) === sgLogicalId) {
      rules.push(props);
    }
  }
  return rules;
}

/**
 * Asserts the given subnets are private-isolated: not public-addressable and
 * with no internet-facing route (no internet gateway, no NAT gateway) on
 * their route tables.
 */
function assertSubnetsAreIsolated(template: Template, subnetLogicalIds: string[]): void {
  const subnets = template.findResources("AWS::EC2::Subnet");
  const routeTableBySubnet = new Map<string, string>();
  for (const assoc of Object.values(
    template.findResources("AWS::EC2::SubnetRouteTableAssociation"),
  )) {
    const props = (assoc as ResourceShape).Properties ?? {};
    const subnetId = referencedLogicalId(props["SubnetId"]);
    const routeTableId = referencedLogicalId(props["RouteTableId"]);
    if (subnetId && routeTableId) routeTableBySubnet.set(subnetId, routeTableId);
  }
  const routeTables = template.findResources("AWS::EC2::RouteTable");

  for (const id of subnetLogicalIds) {
    const subnet = subnets[id] as ResourceShape | undefined;
    assert.ok(subnet, `expected subnet ${id} to exist in the VPC`);
    const subnetProps = subnet.Properties ?? {};
    assert.notEqual(
      subnetProps["MapPublicIpOnLaunch"],
      true,
      `subnet ${id} must not be public-addressable`,
    );

    const routeTableId = routeTableBySubnet.get(id);
    assert.ok(routeTableId, `subnet ${id} has no route table association`);
    const table = routeTables[routeTableId] as ResourceShape | undefined;
    const routes = (table?.Properties?.["Routes"] ?? []) as Record<string, unknown>[];
    for (const route of routes) {
      // The implicit VPC-local route carries GatewayId "local" — that is fine.
      // Anything else (an IGW or NAT gateway reference) leaks to the internet.
      const gatewayId = route["GatewayId"];
      assert.ok(
        gatewayId === undefined || gatewayId === "local",
        `subnet ${id} has an internet-facing route: ${JSON.stringify(route)}`,
      );
      assert.ok(
        !("NatGatewayId" in route),
        `subnet ${id} has an internet-facing route: ${JSON.stringify(route)}`,
      );
    }
  }
}

function subnetLogicalIdsReferencedBy(refs: unknown[]): string[] {
  const ids: string[] = [];
  for (const ref of refs) {
    const id = referencedLogicalId(ref);
    assert.ok(id, `expected a subnet reference, got ${JSON.stringify(ref)}`);
    ids.push(id);
  }
  return ids;
}

test("creates a Postgres 16 db.t4g.small instance with 20GB gp3 and 7-day snapshots", () => {
  const template = synthStack();

  const instances = resourceProperties(template, "AWS::RDS::DBInstance");
  assert.equal(instances.length, 1, "exactly one RDS instance expected");
  const db = instances[0]!;

  assert.equal(db["Engine"], "postgres");
  assert.match(String(db["EngineVersion"]), /^16/, "Postgres 16 major version expected");
  assert.equal(db["DBInstanceClass"], "db.t4g.small");
  assert.equal(String(db["AllocatedStorage"]), "20");
  assert.equal(db["StorageType"], "gp3");
  assert.equal(String(db["BackupRetentionPeriod"]), "7", "automated snapshots retained 7 days");
  assert.equal(db["DBName"], DISPATCH_DATABASE_NAME);
  assert.equal(db["StorageEncrypted"], true, "at-rest encryption expected");
  assert.equal(db["DeletionProtection"], true, "prod state machine rows must be protected");
});

test("RDS is single-AZ: one instance, no standby, no read replicas", () => {
  const template = synthStack();

  const instances = resourceProperties(template, "AWS::RDS::DBInstance");
  assert.equal(instances.length, 1, "no second (standby/replica) DB instance expected");
  assert.notEqual(
    String(instances[0]!["MultiAZ"]),
    "true",
    "single-AZ is the recorded architecture decision for the dispatch data plane",
  );
});

test("RDS is not publicly addressable and sits in the private isolated subnets", () => {
  const template = synthStack();

  const db = resourceProperties(template, "AWS::RDS::DBInstance")[0]!;
  assert.notEqual(db["PubliclyAccessible"], true, "nothing public is allowed");

  const subnetGroups = resourceProperties(template, "AWS::RDS::DBSubnetGroup");
  assert.equal(subnetGroups.length, 1, "one RDS subnet group expected");
  const subnetRefs = (subnetGroups[0]!["SubnetIds"] ?? []) as unknown[];
  assert.ok(subnetRefs.length >= 2, "RDS subnet group must span at least two AZs");

  assertSubnetsAreIsolated(template, subnetLogicalIdsReferencedBy(subnetRefs));
});

test("creates a single-node Redis 7.x cache.t4g.small cluster", () => {
  const template = synthStack();

  const clusters = resourceProperties(template, "AWS::ElastiCache::CacheCluster");
  assert.equal(clusters.length, 1, "exactly one cache cluster expected");
  const redis = clusters[0]!;

  assert.equal(redis["Engine"], "redis");
  assert.match(String(redis["EngineVersion"]), /^7/, "Redis 7.x engine expected");
  assert.equal(redis["CacheNodeType"], "cache.t4g.small");
  assert.equal(
    String(redis["NumCacheNodes"]),
    "1",
    "single node — no replication (RECORDED DECISION, epic #30: the queue is derived replayable state)",
  );
  assert.equal(redis["AutoMinorVersionUpgrade"], true);
});

test("Redis cluster sits in the private isolated subnets", () => {
  const template = synthStack();

  const subnetGroups = resourceProperties(template, "AWS::ElastiCache::SubnetGroup");
  assert.equal(subnetGroups.length, 1, "one cache subnet group expected");
  const subnetRefs = (subnetGroups[0]!["SubnetIds"] ?? []) as unknown[];
  assert.ok(subnetRefs.length >= 2, "cache subnet group must span at least two AZs");

  assertSubnetsAreIsolated(template, subnetLogicalIdsReferencedBy(subnetRefs));
});

test("database and cache security groups accept ingress only from tasks, dispatcher, and bastion", () => {
  const template = synthStack();

  const taskSg = findSecurityGroup(template, TASK_SECURITY_GROUP_DESCRIPTION);
  const dispatcherSg = findSecurityGroup(template, DISPATCHER_SECURITY_GROUP_DESCRIPTION);
  const bastionSg = findSecurityGroup(template, BASTION_SECURITY_GROUP_DESCRIPTION);
  const dbSg = findSecurityGroup(template, DATABASE_SECURITY_GROUP_DESCRIPTION);
  const cacheSg = findSecurityGroup(template, CACHE_SECURITY_GROUP_DESCRIPTION);

  const dbIngress = ingressRulesFor(template, dbSg.logicalId);
  assert.equal(dbIngress.length, 3, "Postgres ingress: tasks, dispatcher, bastion — nothing else");
  assert.deepEqual(
    dbIngress.map((rule) => referencedLogicalId(rule["SourceSecurityGroupId"])).sort(),
    [bastionSg.logicalId, dispatcherSg.logicalId, taskSg.logicalId].sort(),
    "Postgres ingress sources must be exactly the task, dispatcher, and bastion SGs",
  );
  for (const rule of dbIngress) {
    assert.equal(String(rule["FromPort"]), "5432", "Postgres ingress must be port 5432 only");
    assert.equal(String(rule["ToPort"]), "5432", "Postgres ingress must be port 5432 only");
  }

  const cacheIngress = ingressRulesFor(template, cacheSg.logicalId);
  assert.equal(cacheIngress.length, 2, "Redis ingress: tasks and dispatcher — nothing else");
  assert.deepEqual(
    cacheIngress.map((rule) => referencedLogicalId(rule["SourceSecurityGroupId"])).sort(),
    [dispatcherSg.logicalId, taskSg.logicalId].sort(),
    "Redis ingress sources must be exactly the task and dispatcher SGs",
  );
  for (const rule of cacheIngress) {
    assert.equal(String(rule["FromPort"]), "6379", "Redis ingress must be port 6379 only");
    assert.equal(String(rule["ToPort"]), "6379", "Redis ingress must be port 6379 only");
  }

  // The DB and cache SGs are wired to the resources they guard.
  const db = resourceProperties(template, "AWS::RDS::DBInstance")[0]!;
  const dbVpcSgs = (db["VPCSecurityGroups"] ?? []) as unknown[];
  assert.equal(dbVpcSgs.length, 1, "the RDS instance must use exactly one security group");
  assert.equal(
    referencedLogicalId(dbVpcSgs[0]),
    dbSg.logicalId,
    "the RDS instance must be guarded by the database security group",
  );

  const redis = resourceProperties(template, "AWS::ElastiCache::CacheCluster")[0]!;
  const redisSgIds = (redis["VpcSecurityGroupIds"] ?? []) as unknown[];
  assert.equal(redisSgIds.length, 1, "the cache cluster must use exactly one security group");
  assert.equal(
    referencedLogicalId(redisSgIds[0]),
    cacheSg.logicalId,
    "the cache cluster must be guarded by the cache security group",
  );
});

test("database and cache security groups allow no outbound traffic", () => {
  const template = synthStack();

  for (const [name, description] of [
    ["database", DATABASE_SECURITY_GROUP_DESCRIPTION],
    ["cache", CACHE_SECURITY_GROUP_DESCRIPTION],
  ] as const) {
    const sg = findSecurityGroup(template, description);
    const egress = (sg.props["SecurityGroupEgress"] ?? []) as Record<string, unknown>[];
    // allowAllOutbound:false renders as CDK's deny-all sentinel rule
    // (255.255.255.255/32, ICMP 252-86 "Disallow all traffic"), not an empty
    // list — assert exactly that sentinel and nothing else.
    assert.equal(egress.length, 1, `${name} security group must carry only the deny-all sentinel`);
    assert.equal(egress[0]!["CidrIp"], "255.255.255.255/32", `${name} egress must be the deny-all sentinel, not real traffic`);
  }
});

test("no security group allows ingress from the internet", () => {
  const template = synthStack();

  const ingressRules: Record<string, unknown>[] = [];
  for (const sg of resourceProperties(template, "AWS::EC2::SecurityGroup")) {
    ingressRules.push(...((sg["SecurityGroupIngress"] ?? []) as Record<string, unknown>[]));
  }
  for (const resource of Object.values(
    template.findResources("AWS::EC2::SecurityGroupIngress"),
  )) {
    ingressRules.push((resource as ResourceShape).Properties ?? {});
  }

  // 3 (Postgres) + 2 (Redis) + 1 (VPC endpoints, VPC-CIDR-scoped HTTPS).
  assert.equal(ingressRules.length, 6, "unexpected extra ingress rules appeared");
  for (const rule of ingressRules) {
    assert.notEqual(
      rule["CidrIp"],
      "0.0.0.0/0",
      `no security group may accept ingress from the internet: ${JSON.stringify(rule)}`,
    );
  }
});

test("publishes data-plane connection metadata as SSM parameters", () => {
  const template = synthStack();

  const byName = new Map<string, Record<string, unknown>>();
  for (const resource of Object.values(template.findResources("AWS::SSM::Parameter"))) {
    const props = (resource as ResourceShape).Properties ?? {};
    byName.set(String(props["Name"]), props);
  }

  const parameterNames = [
    DISPATCH_DB_HOST_PARAMETER,
    DISPATCH_DB_PORT_PARAMETER,
    DISPATCH_DB_NAME_PARAMETER,
    DISPATCH_CACHE_HOST_PARAMETER,
    DISPATCH_CACHE_PORT_PARAMETER,
  ];
  for (const name of parameterNames) {
    const props = byName.get(name);
    assert.ok(props, `missing SSM parameter ${name}`);
    assert.equal(props!["Type"], "String");
    assert.ok(String(props!["Value"] ?? "").length > 0, `SSM parameter ${name} must carry a value`);
  }

  // The only static value is the database name; hosts/ports are deploy-time
  // tokens resolved by CloudFormation.
  assert.equal(byName.get(DISPATCH_DB_NAME_PARAMETER)!["Value"], DISPATCH_DATABASE_NAME);
});

test("secrets ride Secrets Manager, never the environment", () => {
  const template = synthStack();

  const secrets = resourceProperties(template, "AWS::SecretsManager::Secret");
  assert.equal(
    secrets.length,
    3,
    "expected the Postgres master secret, the redis-url secret, and the dead-man slack-webhook-url secret",
  );

  const redisUrlSecretName = `${DISPATCH_SECRETS_PREFIX}${REDIS_URL_SECRET_ID}`;
  const redisSecret = secrets.find((secret) => secret["Name"] === redisUrlSecretName);
  assert.ok(redisSecret, `missing Secrets Manager secret ${redisUrlSecretName}`);
  // The BullMQ connection string is populated by the human-gated deploy — it
  // must not be generated at synth time (it would be a fake URL, not the
  // real cluster endpoint), and it must never land in SSM or env config.
  assert.equal(
    redisSecret!["GenerateSecretString"],
    undefined,
    "the redis-url secret value must come from the human-gated deploy, not a generated placeholder",
  );

  const dbSecret = secrets.find((secret) => secret["GenerateSecretString"] !== undefined);
  assert.ok(
    dbSecret,
    "expected the CDK auto-generated Postgres master credentials secret in Secrets Manager",
  );
});

// ---------------------------------------------------------------------------
// Dead-man alarm (#35): dispatcher heartbeat → CloudWatch alarm → SNS →
// Slack-pager Lambda → #agent-inbox. The Slack webhook URL itself lives in
// Secrets Manager, populated by the human-gated deploy.
// ---------------------------------------------------------------------------

test("dead-man alarm: five minutes of heartbeat silence breaches and pages via SNS", () => {
  const template = synthStack();

  const alarms = resourceProperties(template, "AWS::CloudWatch::Alarm");
  assert.equal(alarms.length, 1, "exactly one CloudWatch alarm expected");
  const alarm = alarms[0]!;
  assert.equal(alarm["AlarmName"], DEAD_MAN_ALARM_NAME);
  assert.equal(alarm["Namespace"], DEAD_MAN_HEARTBEAT_NAMESPACE);
  assert.equal(alarm["MetricName"], DEAD_MAN_HEARTBEAT_METRIC_NAME);
  assert.equal(alarm["Statistic"], "SampleCount");
  assert.equal(
    String(alarm["Period"]),
    String(DEAD_MAN_ALARM_PERIOD_MINUTES * 60),
    "the alarm must evaluate a five-minute heartbeat window",
  );
  assert.equal(String(alarm["Threshold"]), "1");
  assert.equal(alarm["ComparisonOperator"], "LessThanThreshold");
  assert.equal(String(alarm["EvaluationPeriods"]), "1");
  // Missing data IS the failure: a dead dispatcher emits nothing at all, so
  // missing datapoints must count as a breach, not as "all is well".
  assert.equal(alarm["TreatMissingData"], "breaching");

  // The alarm action must target the dead-man SNS topic.
  const topics = template.findResources("AWS::SNS::Topic");
  const topicIds = Object.keys(topics);
  assert.equal(topicIds.length, 1, "exactly one SNS topic expected");
  const topic = topics[topicIds[0]!] as { Properties?: { TopicName?: string } };
  assert.equal(topic.Properties?.TopicName, DEAD_MAN_SNS_TOPIC_NAME);
  const alarmActions = (alarm["AlarmActions"] as unknown[]) ?? [];
  assert.ok(
    JSON.stringify(alarmActions).includes(topicIds[0]!),
    "the alarm action must target the dead-man SNS topic",
  );
});

test("dead-man SNS topic is a paging path: only CloudWatch alarms may publish", () => {
  const template = synthStack();

  const policies = resourceProperties(template, "AWS::SNS::TopicPolicy");
  assert.ok(policies.length >= 1, "expected a topic resource policy");
  const serializedPolicies = JSON.stringify(policies);
  assert.ok(serializedPolicies.includes("sns:Publish"), "policy must grant publish");
  assert.ok(
    serializedPolicies.includes("cloudwatch.amazonaws.com"),
    "only the CloudWatch alarms service principal may publish to the paging topic",
  );
});

test("dead-man SNS topic delivers to the Slack-pager Lambda", () => {
  const template = synthStack();

  template.hasResource("AWS::SNS::Subscription", {
    Properties: Match.objectLike({ Protocol: "lambda" }),
  });

  // SNS must be allowed to invoke the pager function.
  template.hasResource("AWS::Lambda::Permission", {
    Properties: Match.objectLike({ Principal: "sns.amazonaws.com", Action: "lambda:InvokeFunction" }),
  });
});

test("dead-man Slack Lambda reads its webhook URL from Secrets Manager at runtime", () => {
  const template = synthStack();

  const functions = resourceProperties(template, "AWS::Lambda::Function");
  const pager = functions.find((fn) => fn["FunctionName"] === DEAD_MAN_SLACK_FUNCTION_NAME);
  assert.ok(pager, "expected the dead-man Slack pager Lambda");
  assert.match(String(pager!["Runtime"]), /^nodejs20/);
  assert.equal(pager!["Handler"], "index.handler");

  // The secret ARN rides an env var pointing at the Slack webhook secret —
  // never a literal webhook URL.
  const env = (pager!["Environment"] as { Variables?: Record<string, unknown> })?.Variables ?? {};
  const secretArn = env["SLACK_WEBHOOK_SECRET_ARN"];
  assert.ok(secretArn, "the pager must receive SLACK_WEBHOOK_SECRET_ARN");
  const secretLogicalIds = Object.keys(template.findResources("AWS::SecretsManager::Secret"));
  assert.ok(
    secretLogicalIds.some((logicalId) => JSON.stringify(secretArn).includes(logicalId)),
    "SLACK_WEBHOOK_SECRET_ARN must reference the Slack webhook secret resource",
  );

  // No Slack webhook URL may be baked into the synthesized template.
  assert.ok(
    !JSON.stringify(template.toJSON()).includes("hooks.slack.com"),
    "the Slack webhook URL must never appear in code, env, or stack outputs",
  );

  // The pager's own role may read exactly that one secret — not the whole
  // dispatch prefix.
  const readStatements = roleStatements(template, "cloud-dispatch-dead-man-slack-role").filter(
    (statement) => asArray(statement["Action"]).includes("secretsmanager:GetSecretValue"),
  );
  assert.equal(readStatements.length, 1, "exactly one secrets-read statement expected");
  const serializedRead = JSON.stringify(readStatements[0]);
  assert.ok(
    secretLogicalIds.some((logicalId) => serializedRead.includes(logicalId)),
    "the pager role's secrets-read must be scoped to the Slack webhook secret",
  );
  assert.ok(
    !serializedRead.includes("ptp/prod/dispatch/*"),
    "the pager role must not hold the whole dispatch prefix — that scope belongs to the task role",
  );
});

test("the Slack webhook secret is an empty, human-gated secret under the dispatch prefix", () => {
  const template = synthStack();

  const secrets = resourceProperties(template, "AWS::SecretsManager::Secret");
  const secretName = `${DISPATCH_SECRETS_PREFIX}${SLACK_WEBHOOK_URL_SECRET_ID}`;
  const secret = secrets.find((candidate) => candidate["Name"] === secretName);
  assert.ok(secret, `missing Secrets Manager secret ${secretName}`);
  assert.equal(
    secret!["GenerateSecretString"],
    undefined,
    "the webhook URL must be populated by the human-gated deploy, never generated",
  );
  assert.equal(
    secret!["SecretString"],
    undefined,
    "no webhook URL value may be committed to the template",
  );
});

// ---------------------------------------------------------------------------
// GitHub Actions OIDC deploy role (#35): keyless CI — short-lived STS tokens
// minted from GitHub's OIDC provider, never long-lived AWS keys.
// ---------------------------------------------------------------------------

test("GitHub Actions deploy role: OIDC trust scoped to this repo's main branch and PRs", () => {
  const template = synthStack();

  const roles = template.findResources("AWS::IAM::Role");
  const entry = Object.entries(roles).find(
    ([, role]) =>
      (role as { Properties?: { RoleName?: string } }).Properties?.RoleName ===
      GITHUB_ACTIONS_DEPLOY_ROLE_NAME,
  );
  assert.ok(entry, `expected the ${GITHUB_ACTIONS_DEPLOY_ROLE_NAME} role`);
  const props = (entry![1] as { Properties?: Record<string, unknown> }).Properties ?? {};

  // Keyless: the trust principal is GitHub's OIDC provider, with conditions
  // pinning the token subject to this repository (main pushes + same-repo
  // pull requests). Fork tokens carry a different repo prefix and are
  // refused — untrusted code must never mint a role session.
  const trust = (props["AssumeRolePolicyDocument"] as { Statement?: Record<string, unknown>[] })
    ?.Statement ?? [];
  assert.equal(trust.length, 1, "exactly one trust statement expected");
  const trustJson = JSON.stringify(trust[0]);
  assert.ok(trustJson.includes(GITHUB_OIDC_ISSUER), "trust principal must be GitHub's OIDC provider");
  assert.ok(
    trustJson.includes("repo:pizza-to-the-polls/democracy-delicious-agent"),
    "trust must be scoped to this repository",
  );
  assert.ok(trustJson.includes("ref:refs/heads/main"), "deploys must come from main only");
  assert.ok(trustJson.includes("sts.amazonaws.com"), "the OIDC audience must be pinned to STS");

  // Short-lived sessions: an hour, not the 12-hour default.
  assert.equal(String(props["MaxSessionDuration"]), "3600");
});

test("GitHub Actions deploy role: read-mostly plus scoped deploy, ECR push, and PassRole", () => {
  const template = synthStack();

  const statements = roleStatements(template, GITHUB_ACTIONS_DEPLOY_ROLE_NAME);
  assert.ok(statements.length >= 1, "expected inline policy statements on the deploy role");

  const actions = new Set(statements.flatMap((statement) => asArray(statement["Action"])));
  for (const required of [
    // cdk diff (read-only)
    "cloudformation:DescribeStacks",
    "cloudformation:GetTemplate",
    "cloudformation:ListStackResources",
    // cdk deploy (change sets)
    "cloudformation:CreateChangeSet",
    "cloudformation:ExecuteChangeSet",
    // ECR push of the worker image
    "ecr:PutImage",
    // task definitions embed existing roles
    "iam:PassRole",
    // CDK bootstrap deploy/file-publish roles
    "sts:AssumeRole",
  ]) {
    assert.ok(actions.has(required), `deploy role must include ${required}`);
  }

  // ECR push scoped to the one dispatch repository.
  const repoLogicalId = Object.keys(template.findResources("AWS::ECR::Repository"))[0]!;
  const ecrPush = statements.filter((statement) => asArray(statement["Action"]).includes("ecr:PutImage"));
  assert.equal(ecrPush.length, 1, "exactly one ECR-push statement expected");
  assert.ok(
    JSON.stringify(ecrPush[0]!["Resource"]).includes(repoLogicalId),
    "ECR push must be scoped to the cloud-dispatch repository",
  );

  // CloudFormation mutations scoped to this stack only.
  const cfStatements = statements.filter((statement) =>
    asArray(statement["Action"]).some((action) => action.startsWith("cloudformation:")),
  );
  assert.ok(cfStatements.length >= 1, "expected CloudFormation statements on the deploy role");
  for (const statement of cfStatements) {
    assert.ok(
      JSON.stringify(statement["Resource"]).includes(INFRA_STACK_NAME),
      `CloudFormation permissions must target the ${INFRA_STACK_NAME} stack only: ${JSON.stringify(statement)}`,
    );
  }
});
