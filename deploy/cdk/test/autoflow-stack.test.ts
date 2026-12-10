import { describe, it, expect, beforeAll } from "vitest";
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { AutoflowStack } from "../lib/autoflow-stack.js";

const env = { account: "111111111111", region: "us-east-1" };
let t: Template;
let disposable: Template;

beforeAll(() => {
  t = Template.fromStack(new AutoflowStack(new cdk.App(), "T", { env }));
  disposable = Template.fromStack(new AutoflowStack(new cdk.App(), "D", { env, disposable: true }));
});

describe("database", () => {
  it("is PostgreSQL 16, encrypted with the stack key, private, multi-AZ and protected", () => {
    t.hasResourceProperties("AWS::RDS::DBInstance", {
      Engine: "postgres",
      EngineVersion: Match.stringLikeRegexp("^16"),
      StorageEncrypted: true,
      KmsKeyId: Match.anyValue(),
      PubliclyAccessible: false,
      MultiAZ: true,
      DeletionProtection: true,
      BackupRetentionPeriod: 7,
    });
  });

  it("is reachable from the backend tasks and from nothing else", () => {
    const ingress = Object.entries(t.findResources("AWS::EC2::SecurityGroupIngress")).filter(([, r]) =>
      JSON.stringify((r as any).Properties.GroupId).includes("DbSecurityGroup"),
    );
    expect(ingress).toHaveLength(1);
    const props = (ingress[0]![1] as any).Properties;
    expect(props.CidrIp).toBeUndefined();
    expect(JSON.stringify(props.SourceSecurityGroupId)).toContain("BackendServiceSecurityGroup");
    // and the group itself carries no inline rule that opens it
    const dbGroup = Object.entries(t.findResources("AWS::EC2::SecurityGroup")).find(([k]) => k.startsWith("DbSecurityGroup"))!;
    expect((dbGroup[1] as any).Properties.SecurityGroupIngress).toBeUndefined();
  });

  it("keeps its generated password in Secrets Manager, encrypted with the stack key", () => {
    t.hasResourceProperties("AWS::SecretsManager::Secret", {
      GenerateSecretString: Match.objectLike({ GenerateStringKey: "password" }),
      KmsKeyId: Match.anyValue(),
    });
  });

  it("can be removed only when the stack is built as disposable", () => {
    disposable.hasResource("AWS::RDS::DBInstance", { Properties: { DeletionProtection: false }, DeletionPolicy: "Delete" });
    t.hasResource("AWS::RDS::DBInstance", { DeletionPolicy: "Snapshot" });
  });
});

describe("key", () => {
  it("rotates", () => {
    t.hasResourceProperties("AWS::KMS::Key", { EnableKeyRotation: true });
  });
});

describe("backend service", () => {
  it("runs two Fargate tasks in private subnets with a circuit breaker", () => {
    t.hasResourceProperties("AWS::ECS::Service", {
      LaunchType: "FARGATE",
      DesiredCount: 2,
      DeploymentConfiguration: Match.objectLike({ DeploymentCircuitBreaker: { Enable: true, Rollback: true } }),
      NetworkConfiguration: { AwsvpcConfiguration: Match.objectLike({ AssignPublicIp: "DISABLED" }) },
    });
  });

  it("gets the database secret injected and no password in the environment", () => {
    const defs = Object.values(t.findResources("AWS::ECS::TaskDefinition"));
    const container = (defs[0] as any).Properties.ContainerDefinitions[0];
    expect(container.Secrets.map((s: any) => s.Name)).toContain("DB_SECRET");
    expect(JSON.stringify(container.Environment)).not.toMatch(/password/i);
  });

  it("scales on CPU between two and six tasks", () => {
    t.hasResourceProperties("AWS::ApplicationAutoScaling::ScalableTarget", { MinCapacity: 2, MaxCapacity: 6 });
    t.hasResourceProperties("AWS::ApplicationAutoScaling::ScalingPolicy", {
      TargetTrackingScalingPolicyConfiguration: Match.objectLike({ TargetValue: 60 }),
    });
  });

  it("pulls an immutable, scanned, encrypted image repository", () => {
    t.hasResourceProperties("AWS::ECR::Repository", {
      ImageTagMutability: "IMMUTABLE",
      ImageScanningConfiguration: { ScanOnPush: true },
      EncryptionConfiguration: Match.objectLike({ EncryptionType: "KMS" }),
    });
  });
});

describe("site", () => {
  it("is a private bucket that refuses plain HTTP and is read only through CloudFront", () => {
    t.hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      VersioningConfiguration: { Status: "Enabled" },
    });
    t.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: "Deny", Condition: { Bool: { "aws:SecureTransport": "false" } } }),
          Match.objectLike({ Principal: { Service: "cloudfront.amazonaws.com" }, Condition: Match.anyValue() }),
        ]),
      }),
    });
  });

  it("redirects to HTTPS and attaches the web ACL", () => {
    t.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        WebACLId: Match.anyValue(),
        DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: "redirect-to-https" }),
      }),
    });
  });

  it("has a CLOUDFRONT-scope web ACL with the managed rules and a per-IP rate limit that blocks", () => {
    t.hasResourceProperties("AWS::WAFv2::WebACL", {
      Scope: "CLOUDFRONT",
      DefaultAction: { Allow: {} },
      Rules: Match.arrayWith([
        Match.objectLike({ Statement: { ManagedRuleGroupStatement: { VendorName: "AWS", Name: "AWSManagedRulesCommonRuleSet" } } }),
        Match.objectLike({ Action: { Block: {} }, Statement: { RateBasedStatement: { Limit: 1000, AggregateKeyType: "IP" } } }),
      ]),
    });
  });
});

describe("daily workflow", () => {
  it("is started by a scheduled EventBridge rule", () => {
    t.hasResourceProperties("AWS::Events::Rule", {
      ScheduleExpression: "cron(0 18 * * ? *)",
      Targets: Match.arrayWith([Match.objectLike({ RetryPolicy: { MaximumRetryAttempts: 2 } })]),
    });
  });

  it("retries the task with backoff and fails visibly after the last attempt", () => {
    const machine = Object.values(t.findResources("AWS::StepFunctions::StateMachine"))[0] as any;
    // The Join pieces are plain strings except one Arn, so the text of the definition is the strings joined.
    const pieces = machine.Properties.DefinitionString["Fn::Join"][1] as unknown[];
    const definition = JSON.parse(pieces.map((p) => (typeof p === "string" ? p : "ARN")).join(""));
    const task = definition.States.ArchiveOldExecutions;
    const own = task.Retry.find((r: any) => r.ErrorEquals.includes("States.TaskFailed"));
    expect(own).toMatchObject({ IntervalSeconds: 30, MaxAttempts: 3, BackoffRate: 2 });
    expect(task.Catch[0].Next).toBe("ArchiveFailed");
    expect(definition.States.ArchiveFailed.Type).toBe("Fail");
    t.hasResourceProperties("AWS::StepFunctions::StateMachine", { TracingConfiguration: { Enabled: true } });
  });

  it("lets the function read the database secret and nothing wider", () => {
    const policies = Object.values(t.findResources("AWS::IAM::Policy")) as any[];
    const own = policies.filter((p) => JSON.stringify(p.Properties.Roles).includes("ArchiveFnServiceRole"));
    expect(own.length).toBeGreaterThan(0);
    expect(JSON.stringify(own)).toContain("secretsmanager:GetSecretValue");
    expect(JSON.stringify(policies)).not.toMatch(/"Action":"\*"/);
  });
});

describe("load balancer listener", () => {
  it("is plain HTTP only when no certificate is given", () => {
    t.hasResourceProperties("AWS::ElasticLoadBalancingV2::Listener", { Port: 80, Protocol: "HTTP" });
  });

  it("is HTTPS with a certificate and port 80 only redirects", () => {
    const withCert = Template.fromStack(
      new AutoflowStack(new cdk.App(), "C", {
        env,
        certificateArn: "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-000000000000",
      }),
    );
    withCert.hasResourceProperties("AWS::ElasticLoadBalancingV2::Listener", { Port: 443, Protocol: "HTTPS" });
    withCert.hasResourceProperties("AWS::ElasticLoadBalancingV2::Listener", {
      Port: 80,
      DefaultActions: [Match.objectLike({ Type: "redirect" })],
    });
  });
});

describe("stack-wide", () => {
  it("has no security group open to the world except the load balancer listener", () => {
    const open = Object.values(t.findResources("AWS::EC2::SecurityGroup")).filter((r) =>
      JSON.stringify((r as any).Properties.SecurityGroupIngress ?? []).includes("0.0.0.0/0"),
    );
    expect(open).toHaveLength(1);
  });

  it("is identical when built twice (no clock or random input in the template)", () => {
    const again = Template.fromStack(new AutoflowStack(new cdk.App(), "T", { env })).toJSON();
    expect(again).toEqual(t.toJSON());
  });
});
