import * as cdk from "aws-cdk-lib";
import { AutoflowStack } from "../lib/autoflow-stack.js";

const app = new cdk.App();
// The account is a placeholder so `cdk synth` runs with no AWS credentials. A real deploy
// sets CDK_DEFAULT_ACCOUNT. The region is us-east-1 because the CloudFront web ACL must be there.
new AutoflowStack(app, "AutoflowPro", {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT ?? "111111111111", region: "us-east-1" },
  imageTag: process.env.IMAGE_TAG,
  disposable: process.env.AUTOFLOW_DISPOSABLE === "1",
});
