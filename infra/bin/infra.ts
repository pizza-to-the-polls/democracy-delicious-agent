import { App } from "aws-cdk-lib";
import { DISPATCH_REGION, InfraStack } from "../lib/infra-stack.js";

const app = new App();

new InfraStack(app, "CloudDispatchInfra", {
  // The fleet runs in a single pinned region. Account is intentionally not
  // pinned: the deploying principal's account is resolved at deploy time by
  // the human-gated pipeline, and synth works without credentials.
  env: { region: DISPATCH_REGION },
  description:
    "Cloud dispatch foundation: VPC (private isolated + VPC endpoints), Fargate ECS cluster, ECR worker-image repository, least-privilege task roles, dispatch log groups, and the data plane (RDS Postgres 16 state machine + single-AZ Redis 7 queue).",
});
