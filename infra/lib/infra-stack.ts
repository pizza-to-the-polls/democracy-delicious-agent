import { ArnFormat, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import {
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
import {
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
 * - an SSM parameter exposing the VPC ID for downstream stacks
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
    endpointSecurityGroup.addIngressRule(
      Peer.ipv4(VPC_CIDR),
      Port.tcp(443),
      "Allow tasks in the dispatch VPC to reach the interface endpoints",
    );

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
    // Config exposure: downstream stacks read the VPC ID from SSM instead of
    // cross-stack references, keeping stacks independently deployable.
    // ---------------------------------------------------------------------
    new StringParameter(this, "VpcIdParameter", {
      parameterName: "/ptp/infra/cloud-dispatch/vpc-id",
      stringValue: this.vpc.vpcId,
    });
  }
}
