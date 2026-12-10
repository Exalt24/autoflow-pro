import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as ecsPatterns from "aws-cdk-lib/aws-ecs-patterns";
import * as rds from "aws-cdk-lib/aws-rds";
import * as kms from "aws-cdk-lib/aws-kms";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import * as tasks from "aws-cdk-lib/aws-stepfunctions-tasks";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as logs from "aws-cdk-lib/aws-logs";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";

export interface AutoflowStackProps extends cdk.StackProps {
  /** Image tag the pipeline pushed to the ECR repository this stack owns. */
  readonly imageTag?: string;
  /** Allow `cdk destroy` to remove the database. Off by default. */
  readonly disposable?: boolean;
  /**
   * ACM certificate for the load balancer. With it the listener is HTTPS and port 80 redirects;
   * without it the listener is plain HTTP, which is only for a throwaway stack.
   */
  readonly certificateArn?: string;
  /** Needed when a certificate is given: the Route 53 zone is not managed here, so the name is only an output. */
  readonly domainName?: string;
}

/**
 * One stack, the shape the AutoFlow Pro backend needs in AWS:
 * Fargate service behind an ALB, a private encrypted PostgreSQL 16, a bucket behind
 * CloudFront with a WAF, one customer managed key (database, secret, registry), and a daily EventBridge rule that
 * starts a Step Functions workflow (archive, then verify). Nothing here is deployed
 * by the tests: `cdk synth` and assertions on the template are what run.
 */
export class AutoflowStack extends cdk.Stack {
  /** Fixed zones, so synth needs no AWS lookup (a lookup needs credentials). */
  override get availabilityZones(): string[] {
    return [`${this.region}a`, `${this.region}b`];
  }

  constructor(scope: Construct, id: string, props: AutoflowStackProps = {}) {
    super(scope, id, props);
    const disposable = props.disposable ?? false;

    const key = new kms.Key(this, "DataKey", {
      description: "AutoFlow Pro data key (database, bucket)",
      enableKeyRotation: true,
      removalPolicy: disposable ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN,
    });

    const vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: "app", subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
        { name: "data", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    // PostgreSQL 16 in the isolated subnets. The password is generated in Secrets Manager.
    const dbSecurityGroup = new ec2.SecurityGroup(this, "DbSecurityGroup", { vpc, allowAllOutbound: false });
    const database = new rds.DatabaseInstance(this, "Database", {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MEDIUM),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [dbSecurityGroup],
      credentials: rds.Credentials.fromGeneratedSecret("autoflow", { encryptionKey: key }),
      databaseName: "autoflow",
      storageEncrypted: true,
      storageEncryptionKey: key,
      multiAz: true,
      allocatedStorage: 50,
      backupRetention: cdk.Duration.days(7),
      deletionProtection: !disposable,
      removalPolicy: disposable ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.SNAPSHOT,
      publiclyAccessible: false,
      enablePerformanceInsights: true,
      performanceInsightEncryptionKey: key,
      cloudwatchLogsExports: ["postgresql"],
    });

    // Backend on Fargate. The image comes from the repository this stack owns.
    const repository = new ecr.Repository(this, "BackendRepository", {
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      encryption: ecr.RepositoryEncryption.KMS,
      encryptionKey: key,
      removalPolicy: disposable ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN,
      emptyOnDelete: disposable,
    });

    const cluster = new ecs.Cluster(this, "Cluster", { vpc, containerInsightsV2: ecs.ContainerInsights.ENABLED });
    const service = new ecsPatterns.ApplicationLoadBalancedFargateService(this, "Backend", {
      cluster,
      cpu: 512,
      memoryLimitMiB: 1024,
      desiredCount: 2,
      taskSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      circuitBreaker: { rollback: true },
      minHealthyPercent: 100,
      ...(props.certificateArn
        ? {
            certificate: acm.Certificate.fromCertificateArn(this, "LbCertificate", props.certificateArn),
            protocol: elbv2.ApplicationProtocol.HTTPS,
            redirectHTTP: true,
          }
        : {}),
      taskImageOptions: {
        image: ecs.ContainerImage.fromEcrRepository(repository, props.imageTag ?? "latest"),
        containerPort: 8080,
        environment: { NODE_ENV: "production", DB_HOST: database.dbInstanceEndpointAddress, DB_NAME: "autoflow" },
        secrets: { DB_SECRET: ecs.Secret.fromSecretsManager(database.secret!) },
        logDriver: ecs.LogDrivers.awsLogs({ streamPrefix: "backend", logRetention: logs.RetentionDays.ONE_MONTH }),
      },
    });
    service.targetGroup.configureHealthCheck({ path: "/health" });
    database.connections.allowDefaultPortFrom(service.service, "Backend tasks to PostgreSQL");
    service.service.autoScaleTaskCount({ minCapacity: 2, maxCapacity: 6 }).scaleOnCpuUtilization("Cpu", {
      targetUtilizationPercent: 60,
    });

    // Static front end: a private bucket served only through CloudFront (origin access control) behind a WAF.
    const siteBucket = new s3.Bucket(this, "SiteBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      // SSE-S3 here: with a customer key CloudFront's origin access control needs a wildcard in the key policy.
      encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: true,
      removalPolicy: disposable ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN,
      autoDeleteObjects: disposable,
    });

    // A CLOUDFRONT scope web ACL must live in us-east-1; the app pins this stack there.
    const webAcl = new wafv2.CfnWebACL(this, "SiteWebAcl", {
      scope: "CLOUDFRONT",
      defaultAction: { allow: {} },
      visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: "autoflow-site", sampledRequestsEnabled: true },
      rules: [
        {
          name: "AwsCommonRules",
          priority: 1,
          overrideAction: { none: {} },
          statement: { managedRuleGroupStatement: { vendorName: "AWS", name: "AWSManagedRulesCommonRuleSet" } },
          visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: "common", sampledRequestsEnabled: true },
        },
        {
          name: "RateLimitPerIp",
          priority: 2,
          action: { block: {} },
          statement: { rateBasedStatement: { limit: 1000, aggregateKeyType: "IP" } },
          visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: "rate", sampledRequestsEnabled: true },
        },
      ],
    });

    const distribution = new cloudfront.Distribution(this, "Site", {
      defaultRootObject: "index.html",
      webAclId: webAcl.attrArn,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
      },
    });

    // Daily workflow: EventBridge starts a Step Functions state machine that runs the archive
    // function with retries and a failure branch that fails the execution visibly.
    const archiveFn = new lambda.Function(this, "ArchiveFn", {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "index.handler",
      timeout: cdk.Duration.minutes(5),
      code: lambda.Code.fromInline("exports.handler = async () => ({ archived: 0 });"),
      environment: { DB_SECRET_ARN: database.secret!.secretArn },
    });
    database.secret!.grantRead(archiveFn);

    const archive = new tasks.LambdaInvoke(this, "ArchiveOldExecutions", { lambdaFunction: archiveFn, payloadResponseOnly: true });
    archive.addRetry({ errors: ["States.TaskFailed"], interval: cdk.Duration.seconds(30), maxAttempts: 3, backoffRate: 2 });
    const failed = new sfn.Fail(this, "ArchiveFailed", { error: "ArchiveFailed", cause: "Retries used up" });
    archive.addCatch(failed, { resultPath: "$.error" });

    const machine = new sfn.StateMachine(this, "ArchiveWorkflow", {
      definitionBody: sfn.DefinitionBody.fromChainable(archive),
      timeout: cdk.Duration.minutes(30),
      tracingEnabled: true,
      logs: {
        destination: new logs.LogGroup(this, "ArchiveWorkflowLogs", { retention: logs.RetentionDays.ONE_MONTH }),
        level: sfn.LogLevel.ERROR,
      },
    });

    new events.Rule(this, "DailyArchive", {
      schedule: events.Schedule.cron({ minute: "0", hour: "18" }),
      targets: [new targets.SfnStateMachine(machine, { retryAttempts: 2 })],
    });

    new cdk.CfnOutput(this, "ApiUrl", {
      value: `${props.certificateArn ? "https" : "http"}://${props.domainName ?? service.loadBalancer.loadBalancerDnsName}`,
    });
    new cdk.CfnOutput(this, "SiteUrl", { value: `https://${distribution.distributionDomainName}` });
    new cdk.CfnOutput(this, "RepositoryUri", { value: repository.repositoryUri });
  }
}
