import { ArnFormat, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import {
  InstanceClass,
  InstanceSize,
  InstanceType,
  InterfaceVpcEndpoint,
  InterfaceVpcEndpointAwsService,
  IpAddresses,
  Peer,
  Port,
  SecurityGroup,
  SubnetType,
  Vpc,
  type SubnetSelection,
} from "aws-cdk-lib/aws-ec2";
import { Repository, TagMutability } from "aws-cdk-lib/aws-ecr";
import { Cluster } from "aws-cdk-lib/aws-ecs";
import { CfnCacheCluster, CfnSubnetGroup } from "aws-cdk-lib/aws-elasticache";
import { Alarm, ComparisonOperator, Metric, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { Code, Function as LambdaFunction, Runtime } from "aws-cdk-lib/aws-lambda";
import {
  DatabaseInstance,
  DatabaseInstanceEngine,
  PostgresEngineVersion,
  StorageType,
} from "aws-cdk-lib/aws-rds";
import { Topic } from "aws-cdk-lib/aws-sns";
import { LambdaSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import { CfnSecret } from "aws-cdk-lib/aws-secretsmanager";
import {
  FederatedPrincipal,
  ManagedPolicy,
  PolicyDocument,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from "aws-cdk-lib/aws-iam";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";

/**
 * Single region the cloud-dispatch fleet runs in. Pinned here so that VPC
 * endpoint service names and ARNs synthesize deterministically regardless of
 * ambient AWS configuration.
 */
export const DISPATCH_REGION = "us-west-2";

/**
 * Secret name prefix the dispatch task role may read. Everything below this
 * prefix is dispatch configuration; nothing else in Secrets Manager is
 * reachable from the fleet.
 */
export const DISPATCH_SECRETS_PREFIX = "ptp/prod/dispatch/";

/** Postgres database holding the `dispatches` state machine table. */
export const DISPATCH_DATABASE_NAME = "dispatch";

/** Secrets Manager secret (under {@link DISPATCH_SECRETS_PREFIX}) holding the BullMQ connection string. */
export const REDIS_URL_SECRET_ID = "redis-url";

/** Secrets Manager secret (under {@link DISPATCH_SECRETS_PREFIX}) holding the dead-man Slack incoming-webhook URL. */
export const SLACK_WEBHOOK_URL_SECRET_ID = "slack-webhook-url";

/** CloudWatch namespace/metric the dispatcher heartbeats to (once per poll cycle). */
export const DEAD_MAN_HEARTBEAT_NAMESPACE = "Dispatch";
export const DEAD_MAN_HEARTBEAT_METRIC_NAME = "DispatcherHeartbeat";

/** Physical names of the dead-man pipeline resources (asserted + referenced by runbooks). */
export const DEAD_MAN_SNS_TOPIC_NAME = "dispatch-dead-man";
export const DEAD_MAN_ALARM_NAME = "cloud-dispatch-dead-man";
export const DEAD_MAN_SLACK_FUNCTION_NAME = "cloud-dispatch-dead-man-slack";
export const DEAD_MAN_SLACK_LOG_GROUP_NAME = "/dispatch/dead-man-slack";

/** Minutes of heartbeat silence before the dead-man alarm pages. */
export const DEAD_MAN_ALARM_PERIOD_MINUTES = 5;

/**
 * Logical (synth-time) name of the stack — the CloudFormation stack name and
 * the target of the CI deploy pipeline's scoped CloudFormation permissions.
 */
export const INFRA_STACK_NAME = "CloudDispatchInfra";

/** Physical name of the GitHub Actions OIDC deploy role (short-lived STS sessions, never long-lived keys). */
export const GITHUB_ACTIONS_DEPLOY_ROLE_NAME = "ptp-agent";

/** GitHub OIDC issuer URL. */
export const GITHUB_OIDC_ISSUER = "token.actions.githubusercontent.com";

/** repo:... subject prefix the OIDC trust policy is scoped to. */
const GITHUB_OIDC_REPO = "repo:pizza-to-the-polls/democracy-delicious-agent";

/** Non-secret connection metadata is published to SSM so stacks stay independently deployable. */
export const DISPATCH_DB_HOST_PARAMETER = "/ptp/infra/cloud-dispatch/db-host";
export const DISPATCH_DB_PORT_PARAMETER = "/ptp/infra/cloud-dispatch/db-port";
export const DISPATCH_DB_NAME_PARAMETER = "/ptp/infra/cloud-dispatch/db-name";
export const DISPATCH_CACHE_HOST_PARAMETER = "/ptp/infra/cloud-dispatch/cache-host";
export const DISPATCH_CACHE_PORT_PARAMETER = "/ptp/infra/cloud-dispatch/cache-port";

/** Security-group descriptions. Exported so assertions can locate SGs in the synthesized template. */
export const TASK_SECURITY_GROUP_DESCRIPTION = "Shared security group for cloud-dispatch worker tasks";
export const DISPATCHER_SECURITY_GROUP_DESCRIPTION = "Security group for the cloud-dispatch dispatcher task";
export const BASTION_SECURITY_GROUP_DESCRIPTION = "Reserved for the ops bastion (psql/redis-cli access)";
export const DATABASE_SECURITY_GROUP_DESCRIPTION =
  "Postgres 5432 ingress restricted to dispatch tasks, the dispatcher, and the ops bastion";
export const CACHE_SECURITY_GROUP_DESCRIPTION =
  "Redis 6379 ingress restricted to dispatch tasks and the dispatcher";

/** Private CIDR for the dispatch VPC. Chosen to avoid common home/office ranges. */
const VPC_CIDR = "10.42.0.0/16";

const ECS_TASKS_SERVICE_PRINCIPAL = "ecs-tasks.amazonaws.com";

export interface InfraStackProps extends StackProps {}

/**
 * Greenfield CDK skeleton for cloud dispatch in us-west-2:
 *
 * - a private-isolated VPC (no NAT, no public subnets) with VPC endpoints for
 *   ECR, Secrets Manager, and CloudWatch Logs
 * - a Fargate ECS cluster
 * - an immutable ECR repository for the worker image
 * - least-privilege IAM: task execution role, shared task role, and a
 *   per-class worker role placeholder
 * - CloudWatch log groups for the dispatcher and workers
 * - the data plane (#32): RDS Postgres 16 for the `dispatches` state machine
 *   and single-AZ ElastiCache Redis 7 for the BullMQ queue, both locked to
 *   the task/dispatcher/bastion security groups and unreachable from the
 *   internet
 * - SSM parameters exposing the VPC ID and data-plane endpoints for
 *   downstream stacks
 * - the dead-man alarm (#35): dispatcher-heartbeat CloudWatch alarm → SNS →
 *   Slack-pager Lambda reading its webhook URL from Secrets Manager
 * - a GitHub Actions OIDC deploy role (ptp-agent) for the CI pipeline: short-
 *   lived STS sessions, read-mostly plus scoped deploy/ECR-push permissions
 *
 * Deploy is human-gated (ptp-admin); this stack is synthesized and
 * assertion-tested in CI only.
 */
export class InfraStack extends Stack {
  readonly vpc: Vpc;
  readonly cluster: Cluster;
  readonly repository: Repository;
  readonly taskExecutionRole: Role;
  readonly taskRole: Role;
  readonly workerRole: Role;
  readonly workerLogGroup: LogGroup;
  readonly dispatcherLogGroup: LogGroup;
  readonly taskSecurityGroup: SecurityGroup;
  readonly dispatcherSecurityGroup: SecurityGroup;
  readonly bastionSecurityGroup: SecurityGroup;
  readonly databaseSecurityGroup: SecurityGroup;
  readonly cacheSecurityGroup: SecurityGroup;
  readonly database: DatabaseInstance;
  readonly redisCluster: CfnCacheCluster;
  readonly deadManTopic: Topic;
  readonly deadManSlackFunction: LambdaFunction;
  readonly deadManSlackLogGroup: LogGroup;
  readonly deadManAlarm: Alarm;
  readonly githubActionsDeployRole: Role;

  constructor(scope: Construct, id: string, props: InfraStackProps = {}) {
    super(scope, id, props);

    // ---------------------------------------------------------------------
    // VPC: private isolated subnets only. Tasks reach AWS services through
    // VPC endpoints, so no NAT gateways and nothing publicly addressable.
    // ---------------------------------------------------------------------
    this.vpc = new Vpc(this, "Vpc", {
      vpcName: "cloud-dispatch-vpc",
      maxAzs: 2,
      natGateways: 0,
      ipAddresses: IpAddresses.cidr(VPC_CIDR),
      enableDnsHostnames: true,
      enableDnsSupport: true,
      subnetConfiguration: [
        {
          name: "Dispatch",
          subnetType: SubnetType.PRIVATE_ISOLATED,
          cidrMask: 20,
        },
      ],
    });

    // Shared security group for all interface endpoints: HTTPS ingress from
    // the VPC CIDR only. Endpoints are stateful, so no outbound rules needed.
    const endpointSecurityGroup = new SecurityGroup(this, "VpcEndpointSecurityGroup", {
      vpc: this.vpc,
      description: "HTTPS ingress from the dispatch VPC for its interface endpoints",
      allowAllOutbound: false,
    });
    // No explicit addIngressRule here: InterfaceVpcEndpoint already allows
    // its port from the whole VPC CIDR by default (its auto-rule shows up in
    // synthesis as "from <vpc-cidr>:443"); adding a second would duplicate it.

    const endpointSubnets: SubnetSelection = { subnetType: SubnetType.PRIVATE_ISOLATED };
    const endpoints = [
      { id: "EcrApiEndpoint", service: InterfaceVpcEndpointAwsService.ECR },
      { id: "EcrDockerEndpoint", service: InterfaceVpcEndpointAwsService.ECR_DOCKER },
      { id: "SecretsManagerEndpoint", service: InterfaceVpcEndpointAwsService.SECRETS_MANAGER },
      { id: "CloudWatchLogsEndpoint", service: InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS },
    ];
    for (const endpoint of endpoints) {
      new InterfaceVpcEndpoint(this, endpoint.id, {
        vpc: this.vpc,
        service: endpoint.service,
        subnets: endpointSubnets,
        securityGroups: [endpointSecurityGroup],
      });
    }

    // ---------------------------------------------------------------------
    // ECS cluster (Fargate). No task definitions here yet: the dispatcher
    // task and per-run worker task defs land in later waves.
    // ---------------------------------------------------------------------
    this.cluster = new Cluster(this, "Cluster", {
      clusterName: "cloud-dispatch",
      vpc: this.vpc,
      enableFargateCapacityProviders: true,
    });

    // ---------------------------------------------------------------------
    // ECR repository for the worker image. Immutable tags: images are pushed
    // as `dispatch-<git-sha>` and referenced by digest-able exact tag.
    // ---------------------------------------------------------------------
    this.repository = new Repository(this, "WorkerImageRepository", {
      repositoryName: "cloud-dispatch",
      imageScanOnPush: true,
      imageTagMutability: TagMutability.IMMUTABLE,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ---------------------------------------------------------------------
    // CloudWatch log groups. Created before the roles so the IAM policy can
    // reference their ARNs.
    // ---------------------------------------------------------------------
    this.workerLogGroup = new LogGroup(this, "WorkerLogGroup", {
      logGroupName: "/dispatch/worker",
      retention: RetentionDays.ONE_MONTH,
    });
    this.dispatcherLogGroup = new LogGroup(this, "DispatcherLogGroup", {
      logGroupName: "/dispatch/dispatcher",
      retention: RetentionDays.ONE_MONTH,
    });

    // ---------------------------------------------------------------------
    // IAM.
    // ---------------------------------------------------------------------
    // Task execution role: what the ECS agent itself assumes to pull the
    // image and write the awslogs driver output. The AWS-managed execution
    // policy covers exactly that (ECR pull + log write); nothing extra.
    this.taskExecutionRole = new Role(this, "TaskExecutionRole", {
      roleName: "cloud-dispatch-execution-role",
      assumedBy: new ServicePrincipal(ECS_TASKS_SERVICE_PRINCIPAL),
      managedPolicies: [
        ManagedPolicy.fromAwsManagedPolicyName("service-role/AmazonECSTaskExecutionRolePolicy"),
      ],
      description:
        "ECS agent role for cloud-dispatch: pulls the worker image from ECR and writes container logs to CloudWatch.",
    });

    // Secrets Manager ARNs join resource and name with a COLON
    // (arn:...:secret:NAME — confirmed against live ARNs in the account),
    // which is formatArn's COLON_RESOURCE_NAME format, not the default
    // slash join.
    const secretArnPrefix = Stack.of(this).formatArn({
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
      service: "secretsmanager",
      resource: "secret",
      resourceName: `${DISPATCH_SECRETS_PREFIX}*`,
    });

    this.taskRole = new Role(this, "TaskRole", {
      roleName: "cloud-dispatch-task-role",
      assumedBy: new ServicePrincipal(ECS_TASKS_SERVICE_PRINCIPAL),
      description:
        "Runtime role for all cloud-dispatch tasks: scoped ECR pull, dispatch-prefixed Secrets Manager reads, and writes to the dispatch log groups.",
      inlinePolicies: {
        "dispatch-runtime": new PolicyDocument({
          statements: [
            // ecr:GetAuthorizationToken does not support resource-level
            // permissions; AWS requires it on Resource "*". Every other
            // statement below is scoped to an explicit ARN.
            new PolicyStatement({
              sid: "EcrGetAuthorizationToken",
              actions: ["ecr:GetAuthorizationToken"],
              resources: ["*"],
            }),
            new PolicyStatement({
              sid: "EcrPullWorkerImage",
              actions: [
                "ecr:BatchCheckLayerAvailability",
                "ecr:BatchGetImage",
                "ecr:GetDownloadUrlForLayer",
              ],
              resources: [this.repository.repositoryArn],
            }),
            new PolicyStatement({
              sid: "ReadDispatchSecrets",
              actions: ["secretsmanager:GetSecretValue"],
              resources: [secretArnPrefix],
            }),
            new PolicyStatement({
              sid: "WriteDispatchLogs",
              actions: ["logs:CreateLogStream", "logs:DescribeLogStreams", "logs:PutLogEvents"],
              resources: [this.workerLogGroup.logGroupArn, this.dispatcherLogGroup.logGroupArn],
            }),
          ],
        }),
      },
    });

    // Per-class worker role placeholder. Worker classes (e.g. dd-agent,
    // ordering-bot) will attach their own least-privilege inline policies to
    // their own roles in a later wave; this role reserves the pattern and
    // makes an assumable role ARN available for task definitions now.
    this.workerRole = new Role(this, "WorkerRole", {
      roleName: "cloud-dispatch-worker-role",
      assumedBy: new ServicePrincipal(ECS_TASKS_SERVICE_PRINCIPAL),
      description:
        "Placeholder for per-class cloud-dispatch worker roles. Deliberately policy-free until a worker class defines its least-privilege scope.",
    });

    // ---------------------------------------------------------------------
    // Data-plane security groups (#32). The RDS and Redis security groups
    // accept ingress ONLY from the task/dispatcher/bastion security groups
    // (SG-to-SG rules — never a CIDR) and are egress-restricted, so nothing
    // here is publicly addressable.
    //
    // The task and dispatcher security groups are where the ECS task
    // definitions (later waves) will attach; the bastion security group is
    // reserved for the ops bastion so Postgres access never has to be
    // widened to a CIDR later.
    // ---------------------------------------------------------------------
    this.taskSecurityGroup = new SecurityGroup(this, "TaskSecurityGroup", {
      vpc: this.vpc,
      description: TASK_SECURITY_GROUP_DESCRIPTION,
    });
    this.dispatcherSecurityGroup = new SecurityGroup(this, "DispatcherSecurityGroup", {
      vpc: this.vpc,
      description: DISPATCHER_SECURITY_GROUP_DESCRIPTION,
    });
    this.bastionSecurityGroup = new SecurityGroup(this, "BastionSecurityGroup", {
      vpc: this.vpc,
      description: BASTION_SECURITY_GROUP_DESCRIPTION,
    });

    this.databaseSecurityGroup = new SecurityGroup(this, "DatabaseSecurityGroup", {
      vpc: this.vpc,
      description: DATABASE_SECURITY_GROUP_DESCRIPTION,
      allowAllOutbound: false,
    });
    this.databaseSecurityGroup.addIngressRule(
      Peer.securityGroupId(this.taskSecurityGroup.securityGroupId),
      Port.tcp(5432),
      "Worker tasks read and write the dispatches state machine",
    );
    this.databaseSecurityGroup.addIngressRule(
      Peer.securityGroupId(this.dispatcherSecurityGroup.securityGroupId),
      Port.tcp(5432),
      "The dispatcher owns the dispatches state machine",
    );
    this.databaseSecurityGroup.addIngressRule(
      Peer.securityGroupId(this.bastionSecurityGroup.securityGroupId),
      Port.tcp(5432),
      "Ops bastion for psql against the dispatch database",
    );

    this.cacheSecurityGroup = new SecurityGroup(this, "CacheSecurityGroup", {
      vpc: this.vpc,
      description: CACHE_SECURITY_GROUP_DESCRIPTION,
      allowAllOutbound: false,
    });
    this.cacheSecurityGroup.addIngressRule(
      Peer.securityGroupId(this.taskSecurityGroup.securityGroupId),
      Port.tcp(6379),
      "Workers consume BullMQ jobs from the dispatch queue",
    );
    this.cacheSecurityGroup.addIngressRule(
      Peer.securityGroupId(this.dispatcherSecurityGroup.securityGroupId),
      Port.tcp(6379),
      "The dispatcher enqueues BullMQ jobs",
    );

    // ---------------------------------------------------------------------
    // RDS Postgres 16: the durable dispatch state machine store. Single-AZ
    // db.t4g.small with 20GB gp3 and 7-day automated snapshots. Schema
    // ownership stays with the application layer (#49/#50 own the
    // `dispatches` DDL in src/dispatcher/store.ts) — CDK creates the
    // database, never runs migrations.
    //
    // Master credentials are auto-generated by CDK and stored in Secrets
    // Manager; nothing is committed to the environment.
    // ---------------------------------------------------------------------
    this.database = new DatabaseInstance(this, "DispatchDatabase", {
      engine: DatabaseInstanceEngine.postgres({ version: PostgresEngineVersion.VER_16 }),
      vpc: this.vpc,
      vpcSubnets: { subnetType: SubnetType.PRIVATE_ISOLATED },
      securityGroups: [this.databaseSecurityGroup],
      instanceType: InstanceType.of(InstanceClass.T4G, InstanceSize.SMALL),
      storageType: StorageType.GP3,
      allocatedStorage: 20,
      backupRetention: Duration.days(7),
      multiAz: false,
      databaseName: DISPATCH_DATABASE_NAME,
      storageEncrypted: true,
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ---------------------------------------------------------------------
    // ElastiCache Redis: the BullMQ queue backend. Single-AZ, no replication
    // (RECORDED DECISION, epic #30): the queue is derived replayable state —
    // GitHub labels + Postgres are the source of truth — so a dead cache node
    // is a minutes-level blip, not data loss. Escalation path if ordering bots
    // join the queue or maintenance-window blips start to hurt: move to
    // serverless Redis.
    // ---------------------------------------------------------------------
    const cacheSubnetGroup = new CfnSubnetGroup(this, "CacheSubnetGroup", {
      description: "Private isolated subnets for the cloud-dispatch Redis queue",
      subnetIds: this.vpc.selectSubnets({ subnetType: SubnetType.PRIVATE_ISOLATED }).subnetIds,
    });
    this.redisCluster = new CfnCacheCluster(this, "DispatchQueueCache", {
      clusterName: "cloud-dispatch-queue",
      engine: "redis",
      engineVersion: "7.1",
      cacheNodeType: "cache.t4g.small",
      numCacheNodes: 1,
      cacheSubnetGroupName: cacheSubnetGroup.ref,
      vpcSecurityGroupIds: [this.cacheSecurityGroup.securityGroupId],
      autoMinorVersionUpgrade: true,
    });

    // The BullMQ connection string (redis://[auth@]host:port) rides Secrets
    // Manager under the dispatch prefix the task role may read. The secret is
    // created empty here and its value is populated by the human-gated deploy
    // — it is never committed to git or the environment.
    // CfnSecret, not the L2 Secret: the L2 emits `GenerateSecretString: {}`
    // even with no generator configured — which GENERATES a random value at
    // deploy time. This secret must stay EMPTY until the human-gated deploy
    // sets the real connection string.
    new CfnSecret(this, "RedisUrlSecret", {
      name: `${DISPATCH_SECRETS_PREFIX}${REDIS_URL_SECRET_ID}`,
      description:
        "BullMQ Redis connection string for the cloud-dispatch queue. Value is set at deploy time by ptp-admin; never committed.",
    });

    // ---------------------------------------------------------------------
    // Dead-man alarm (#35): the always-on dispatcher emits a
    // Dispatch/DispatcherHeartbeat datapoint once per poll cycle. Five minutes
    // of silence means the fleet's brain is dead — missing data counts as a
    // breach, because "nothing arrived" IS the failure. The alarm publishes
    // to an SNS topic whose subscriber Lambda posts to the #agent-inbox
    // Slack channel. The Slack webhook URL itself lives in Secrets Manager
    // (populated by the human-gated deploy), never in code, env, or outputs.
    //
    // The heartbeat is a CUSTOM metric rather than ECS Service/TaskCount:
    // it pages on "the dispatcher stopped thinking" regardless of hosting
    // model (local dev, Fargate, or whatever wave 3 changes).
    // ---------------------------------------------------------------------
    this.deadManTopic = new Topic(this, "DeadManTopic", {
      topicName: DEAD_MAN_SNS_TOPIC_NAME,
      displayName: "cloud-dispatch dead-man",
    });
    // Only the alarm service may publish; nothing else — the topic is a
    // paging path, not a general-purpose notification bus.
    this.deadManTopic.addToResourcePolicy(
      new PolicyStatement({
        sid: "AllowCloudWatchAlarmsToPublish",
        actions: ["sns:Publish"],
        principals: [new ServicePrincipal("cloudwatch.amazonaws.com")],
        resources: [this.deadManTopic.topicArn],
      }),
    );

    this.deadManSlackLogGroup = new LogGroup(this, "DeadManSlackLogGroup", {
      logGroupName: DEAD_MAN_SLACK_LOG_GROUP_NAME,
      retention: RetentionDays.ONE_MONTH,
    });
    const slackWebhookSecret = new CfnSecret(this, "SlackWebhookUrlSecret", {
      name: `${DISPATCH_SECRETS_PREFIX}${SLACK_WEBHOOK_URL_SECRET_ID}`,
      description:
        "Slack incoming-webhook URL for the dispatch dead-man alarm (#agent-inbox). Value is set at deploy time by ptp-admin; never committed.",
    });
    const deadManRole = new Role(this, "DeadManSlackRole", {
      roleName: "cloud-dispatch-dead-man-slack-role",
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
      description:
        "Dead-man alarm pager: reads the Slack webhook URL from Secrets Manager and posts alarm notifications to #agent-inbox.",
      inlinePolicies: {
        "dead-man-slack": new PolicyDocument({
          statements: [
            // Scoped to exactly the one secret this handler may read — not the
            // whole dispatch prefix (that scope belongs to the task role).
            new PolicyStatement({
              sid: "ReadSlackWebhookSecret",
              actions: ["secretsmanager:GetSecretValue"],
              resources: [slackWebhookSecret.getAtt("Arn").toString()],
            }),
            new PolicyStatement({
              sid: "WriteOwnLogs",
              actions: ["logs:CreateLogStream", "logs:DescribeLogStreams", "logs:PutLogEvents"],
              resources: [this.deadManSlackLogGroup.logGroupArn],
            }),
          ],
        }),
      },
    });
    this.deadManSlackFunction = new LambdaFunction(this, "DeadManSlackFunction", {
      functionName: DEAD_MAN_SLACK_FUNCTION_NAME,
      description:
        "Posts cloud-dispatch dead-man alarm notifications to the #agent-inbox Slack channel. Zero bundled deps: SDK v3 ships in the nodejs20 runtime.",
      runtime: Runtime.NODEJS_20_X,
      handler: "index.handler",
      // Resolved relative to the infra package root (cdk runs from infra/).
      code: Code.fromAsset("lambdas/dead-man-slack"),
      role: deadManRole,
      logGroup: this.deadManSlackLogGroup,
      timeout: Duration.seconds(10),
      memorySize: 128,
      environment: {
        SLACK_WEBHOOK_SECRET_ARN: slackWebhookSecret.getAtt("Arn").toString(),
      },
    });
    this.deadManTopic.addSubscription(new LambdaSubscription(this.deadManSlackFunction));

    this.deadManAlarm = new Alarm(this, "DispatcherDeadManAlarm", {
      alarmName: DEAD_MAN_ALARM_NAME,
      alarmDescription:
        "cloud-dispatch dispatcher heartbeat lost: no DispatcherHeartbeat datapoint for five minutes — the unattended fleet is unattended to no one. Pages #agent-inbox via SNS.",
      metric: new Metric({
        namespace: DEAD_MAN_HEARTBEAT_NAMESPACE,
        metricName: DEAD_MAN_HEARTBEAT_METRIC_NAME,
        statistic: "SampleCount",
        period: Duration.minutes(DEAD_MAN_ALARM_PERIOD_MINUTES),
      }),
      threshold: 1,
      comparisonOperator: ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.BREACHING,
    });
    this.deadManAlarm.addAlarmAction(new SnsAction(this.deadManTopic));

    // ---------------------------------------------------------------------
    // GitHub Actions OIDC deploy role (#35): CI assumes this role with a
    // short-lived STS token minted from GitHub's OIDC provider — no
    // long-lived AWS keys anywhere in the pipeline. Trust is scoped to this
    // repository: main-branch pushes (deploys + ECR push) and same-repo pull
    // requests (read-only cdk diff). Fork tokens are refused: untrusted code
    // must never mint a role session. Max session duration is one hour.
    // ---------------------------------------------------------------------
    const stackArn = this.formatArn({
      service: "cloudformation",
      resource: "stack",
      resourceName: `${INFRA_STACK_NAME}/*`,
    });
    this.githubActionsDeployRole = new Role(this, "GitHubActionsDeployRole", {
      roleName: GITHUB_ACTIONS_DEPLOY_ROLE_NAME,
      description:
        "OIDC role for GitHub Actions CI/CD: read-mostly plus the specific deploy permissions (cdk diff/deploy on the infra stack, ECR push). Assumed with short-lived OIDC tokens only.",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new FederatedPrincipal(GITHUB_OIDC_ISSUER, {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": [
            `${GITHUB_OIDC_REPO}:ref:refs/heads/main`,
            `${GITHUB_OIDC_REPO}:pull_request`,
          ],
        },
      }),
      inlinePolicies: {
        "cdk-diff-and-deploy": new PolicyDocument({
          statements: [
            // Read: what cdk diff needs (template + resources of this stack).
            new PolicyStatement({
              sid: "CloudFormationReadStack",
              actions: [
                "cloudformation:DescribeStacks",
                "cloudformation:DescribeStackEvents",
                "cloudformation:GetTemplate",
                "cloudformation:ListStackResources",
              ],
              resources: [stackArn],
            }),
            // Deploy: change sets against this stack only — nothing else in
            // the account is deployable with this role.
            new PolicyStatement({
              sid: "CloudFormationDeployStack",
              actions: [
                "cloudformation:CreateStack",
                "cloudformation:UpdateStack",
                "cloudformation:DeleteStack",
                "cloudformation:RollbackStack",
                "cloudformation:CreateChangeSet",
                "cloudformation:ExecuteChangeSet",
                "cloudformation:DeleteChangeSet",
                "cloudformation:DescribeChangeSet",
              ],
              resources: [stackArn],
            }),
            // CDK asset upload: the bootstrap asset bucket only (fixed
            // cdk-hnb659fds naming created by `cdk bootstrap`). Account is
            // not pinned in synth, hence the wildcard.
            new PolicyStatement({
              sid: "CdkAssetBucket",
              actions: ["s3:ListBucket", "s3:GetBucketLocation"],
              resources: ["arn:aws:s3:::cdk-hnb659fds-*"],
            }),
            new PolicyStatement({
              sid: "CdkAssetObjects",
              actions: [
                "s3:PutObject",
                "s3:GetObject",
                "s3:DeleteObject",
                "s3:AbortMultipartUpload",
              ],
              resources: ["arn:aws:s3:::cdk-hnb659fds-*/*"],
            }),
            // cdk deploy assumes the bootstrap deploy/file-publish roles for
            // the heavy lifting (IAM/EC2/RDS mutations ride those roles).
            new PolicyStatement({
              sid: "AssumeCdkBootstrapRoles",
              actions: ["sts:AssumeRole"],
              resources: ["arn:aws:iam::*:role/cdk-hnb659fds-*"],
            }),
            // ECR push of the worker image (docker push from CI). Scoped to
            // the one repository; GetAuthorizationToken cannot be scoped.
            new PolicyStatement({
              sid: "EcrPushWorkerImage",
              actions: [
                "ecr:BatchCheckLayerAvailability",
                "ecr:InitiateLayerUpload",
                "ecr:UploadLayerPart",
                "ecr:CompleteLayerUpload",
                "ecr:PutImage",
              ],
              resources: [this.repository.repositoryArn],
            }),
            // See task-role comment: AWS requires this one on Resource "*".
            new PolicyStatement({
              sid: "EcrGetAuthorizationToken",
              actions: ["ecr:GetAuthorizationToken"],
              resources: ["*"],
            }),
            // CI never creates IAM entities directly, but CloudFormation
            // task definitions embed existing roles — passing them needs
            // iam:PassRole scoped to the dispatch roles.
            new PolicyStatement({
              sid: "PassDispatchRoles",
              actions: ["iam:PassRole"],
              resources: [
                this.taskExecutionRole.roleArn,
                this.taskRole.roleArn,
                this.workerRole.roleArn,
              ],
            }),
          ],
        }),
      },
    });

    // ---------------------------------------------------------------------
    // Config exposure: downstream stacks read the VPC ID and data-plane
    // endpoints from SSM instead of cross-stack references, keeping stacks
    // independently deployable. Only NON-SECRET values live in SSM — the
    // Postgres master password is CDK-managed in Secrets Manager and the
    // Redis connection string is the secret above.
    // ---------------------------------------------------------------------
    new StringParameter(this, "VpcIdParameter", {
      parameterName: "/ptp/infra/cloud-dispatch/vpc-id",
      stringValue: this.vpc.vpcId,
    });
    new StringParameter(this, "DbHostParameter", {
      parameterName: DISPATCH_DB_HOST_PARAMETER,
      stringValue: this.database.instanceEndpoint.hostname,
    });
    new StringParameter(this, "DbPortParameter", {
      parameterName: DISPATCH_DB_PORT_PARAMETER,
      stringValue: String(this.database.instanceEndpoint.port),
    });
    new StringParameter(this, "DbNameParameter", {
      parameterName: DISPATCH_DB_NAME_PARAMETER,
      stringValue: DISPATCH_DATABASE_NAME,
    });
    new StringParameter(this, "CacheHostParameter", {
      parameterName: DISPATCH_CACHE_HOST_PARAMETER,
      stringValue: this.redisCluster.attrRedisEndpointAddress,
    });
    new StringParameter(this, "CachePortParameter", {
      parameterName: DISPATCH_CACHE_PORT_PARAMETER,
      stringValue: this.redisCluster.attrRedisEndpointPort,
    });
  }
}
