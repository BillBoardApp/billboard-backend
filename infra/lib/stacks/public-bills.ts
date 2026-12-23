import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as certificatemanager from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as codedeploy from 'aws-cdk-lib/aws-codedeploy';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { Construct } from 'constructs';
import {
  PUBLIC_BILL_FILES_RATE_LIMIT_PER_5_MINUTES,
  PUBLIC_BILLS_DAILY_BYTES_ALARM_THRESHOLD,
  PUBLIC_BILLS_RATE_LIMIT_PER_5_MINUTES,
  PUBLIC_BILLS_USAGE_PLAN_THROTTLE,
} from '../config/abuse-limits';
import { BILL_STORE_BUCKET_NAME, HOUSE_WEEKLY_LIST_KEY } from '../config/congress-store-constants';
import {
  PUBLIC_BILLS_BROWSE_ENABLED,
  PUBLIC_BILLS_INDEX_PATH,
  PUBLIC_BILLS_LAST_CHECKED_MAX_AGE_MINUTES,
  PUBLIC_BILLS_LAST_RUN_KEY,
  PUBLIC_BILLS_METRIC_NAMESPACE,
  PUBLIC_BILLS_PREFIX,
  PUBLIC_BILLS_SOURCE_KEY,
  PUBLISH_PUBLIC_BILLS_MEMORY_MB,
  PUBLISH_PUBLIC_BILLS_SCHEDULE_EXPRESSION,
  PUBLISH_PUBLIC_BILLS_SCHEDULE_MAX_EVENT_AGE_SECONDS,
  PUBLISH_PUBLIC_BILLS_SCHEDULE_MAX_RETRY_ATTEMPTS,
  PUBLISH_PUBLIC_BILLS_TIMEOUT_SECONDS,
} from '../config/public-bills-constants';
import { alarmTopicFromName } from './helpers/alarm-topic';
import { addProdAliasWithDeployment } from './helpers/codedeploy-utils';
import { storeBucket } from './helpers/data-store-refs';
import { createReleasedNodeLambda } from './helpers/lambda-utils';
import { grantScheduledJobFailuresSend, scheduledJobFailuresQueue } from './helpers/scheduled-job-failures';
import { SHARE_PUBLIC_API_QUERY_STRINGS } from './share-site';

export interface PublicBillsStackProps extends cdk.StackProps {
  readonly lambdaArtifactsBucket: s3.IBucket;
  /** The user API, whose public processed-bill route serves single bills. */
  readonly userApi: apigateway.RestApi;
  /** The private bucket PublishBillsManifest writes the bill list to. This stack only reads it. */
  readonly billsManifestSnapshotBucket: s3.IBucket;
  readonly domainName: string;
  readonly hostedZone: route53.HostedZoneAttributes;
  /** The website's addresses, whose pages may read the files from a browser. */
  readonly websiteDomainNames: readonly string[];
}

const pathMatches = (
  positionalConstraint: 'EXACTLY' | 'STARTS_WITH',
  searchString: string,
): wafv2.CfnWebACL.StatementProperty => ({
  byteMatchStatement: {
    fieldToMatch: { uriPath: {} },
    positionalConstraint,
    searchString,
    textTransformations: [{ priority: 0, type: 'NONE' }],
  },
});

/** A rule that blocks an IP over `limit` requests in 5 minutes, with a 429 and no sampled requests. */
const rateLimitRule = (
  name: string,
  priority: number,
  limit: number,
  scopeDownStatement?: wafv2.CfnWebACL.StatementProperty,
): wafv2.CfnWebACL.RuleProperty => ({
  name,
  priority,
  statement: { rateBasedStatement: { aggregateKeyType: 'IP', limit, ...(scopeDownStatement ? { scopeDownStatement } : {}) } },
  // Not WAF's usual 403, which S3 also answers for a file that is not there.
  action: { block: { customResponse: { responseCode: 429 } } },
  visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: name, sampledRequestsEnabled: false },
});

/**
 * The public bill files: the bill list for people without an account, which the app's Browse and the website's Where
 * bills stand page read. PublishPublicBills copies the named public fields of the finished private list into a bucket of
 * its own every 30 minutes, and CloudFront serves that bucket, and single bills from the public API route, at an address
 * of its own. Their index also has the House's weekly lists, for the signed-in app too.
 *
 * - Its own bucket, because each website deploy deletes what it does not know from the website's.
 * - Its own address, because the website's keeps access logs with IP addresses and this one keeps no record of who read
 *   what (a project decision of 2026-12-22): no access logs, no real-time logs, no WAF logs and no sampled requests. Do
 *   not turn any of them on unless the privacy policy says so first.
 * - Its own API key and speed limit, made here, so UserAPIServiceStack, which is close to CloudFormation's limit of 500
 *   resources, gets none.
 *
 * To stop everything in an emergency, disable the distribution: Browse, the page's list and the lines from the House's
 * weekly lists stop, and nothing else signed in depends on it. To stop only Browse, set PUBLIC_BILLS_BROWSE_ENABLED to 'false'.
 */
export class PublicBillsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: PublicBillsStackProps) {
    super(scope, id, props);

    // Derived data, rewritten from the private list, so there is no versioning.
    const filesBucket = new s3.Bucket(this, 'PublicBillsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // ── The job ──────────────────────────────────────────────────────────────

    const publisher = createReleasedNodeLambda(this, 'PublishPublicBills', {
      functionName: 'PublishPublicBills',
      artifactName: 'publishPublicBills',
      artifactsBucket: props.lambdaArtifactsBucket,
      memorySize: PUBLISH_PUBLIC_BILLS_MEMORY_MB,
      timeout: cdk.Duration.seconds(PUBLISH_PUBLIC_BILLS_TIMEOUT_SECONDS),
      environment: {
        MANIFEST_SNAPSHOT_BUCKET: props.billsManifestSnapshotBucket.bucketName,
        MANIFEST_SNAPSHOT_KEY: PUBLIC_BILLS_SOURCE_KEY,
        MANIFEST_LAST_RUN_KEY: PUBLIC_BILLS_LAST_RUN_KEY,
        PUBLIC_BILLS_BUCKET: filesBucket.bucketName,
        BROWSE_ENABLED: PUBLIC_BILLS_BROWSE_ENABLED,
        BILL_STORE_BUCKET: BILL_STORE_BUCKET_NAME,
        HOUSE_WEEKLY_LIST_KEY,
      },
    });
    const billStoreBucket = storeBucket(this, 'billStore');
    publisher.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [
          ...[PUBLIC_BILLS_SOURCE_KEY, PUBLIC_BILLS_LAST_RUN_KEY].map((key) =>
            props.billsManifestSnapshotBucket.arnForObjects(key)),
          // HouseWeeklyListPoller's file, and nothing else of the bill store.
          billStoreBucket.arnForObjects(HOUSE_WEEKLY_LIST_KEY),
        ],
      }),
    );
    publisher.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        resources: [filesBucket.arnForObjects(`${PUBLIC_BILLS_PREFIX}*`)],
      }),
    );
    // Without it S3 answers 403, not 404, for a file that is not there yet; the job also lists its own files to delete
    // the old ones.
    publisher.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [props.billsManifestSnapshotBucket.bucketArn, billStoreBucket.bucketArn, filesBucket.bucketArn],
      }),
    );

    const { alias } = addProdAliasWithDeployment(
      this,
      'PublishPublicBills',
      publisher,
      new codedeploy.LambdaApplication(this, 'PublicBillsApp', { applicationName: 'PublicBills' }),
      codedeploy.LambdaDeploymentConfig.ALL_AT_ONCE,
      [],
      { deploymentKind: 'worker' },
    );
    // The next scheduled run replaces a failed one, as for PublishBillsManifest.
    alias.configureAsyncInvoke({ retryAttempts: 0 });

    const schedulerRole = new iam.Role(this, 'PublishPublicBillsSchedulerRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com'),
    });
    schedulerRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [alias.functionArn] }),
    );
    grantScheduledJobFailuresSend(schedulerRole);
    new scheduler.CfnSchedule(this, 'PublishPublicBillsSchedule', {
      description: 'Writes the public bill files every 30 minutes from the finished private bill list.',
      flexibleTimeWindow: { mode: 'OFF' },
      scheduleExpression: PUBLISH_PUBLIC_BILLS_SCHEDULE_EXPRESSION,
      state: 'ENABLED',
      target: {
        arn: alias.functionArn,
        roleArn: schedulerRole.roleArn,
        deadLetterConfig: { arn: scheduledJobFailuresQueue(this).queueArn },
        retryPolicy: {
          maximumEventAgeInSeconds: PUBLISH_PUBLIC_BILLS_SCHEDULE_MAX_EVENT_AGE_SECONDS,
          maximumRetryAttempts: PUBLISH_PUBLIC_BILLS_SCHEDULE_MAX_RETRY_ATTEMPTS,
        },
      },
    });

    // ── The address ──────────────────────────────────────────────────────────

    const originApiKeyValue = new secretsmanager.Secret(this, 'PublicBillsOriginApiKeySecret', {
      secretName: 'Billboard/PublicBillsOriginApiKey',
      generateSecretString: { excludePunctuation: true, passwordLength: 48 },
    }).secretValue.unsafeUnwrap();
    const usagePlan = new apigateway.UsagePlan(this, 'PublicBillsUsagePlan', {
      name: 'BillboardPublicBillsUsagePlan',
      // Of the API's routes only GET /public/processed-bill asks for a key, so the plan's own limit is that route's.
      throttle: PUBLIC_BILLS_USAGE_PLAN_THROTTLE,
      apiStages: [{ stage: props.userApi.deploymentStage }],
    });
    usagePlan.addApiKey(
      new apigateway.ApiKey(this, 'PublicBillsApiKey', {
        apiKeyName: 'BillboardPublicBillsApiKey',
        value: originApiKeyValue,
        description: 'Private key CloudFront sends for the public bills address when it asks for a single bill.',
      }),
    );

    const webAcl = new wafv2.CfnWebACL(this, 'PublicBillsWebAcl', {
      scope: 'CLOUDFRONT',
      defaultAction: { allow: {} },
      visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: 'PublicBillsWebAcl', sampledRequestsEnabled: false },
      rules: [
        rateLimitRule('PublicBillsRateLimitRule', 0, PUBLIC_BILLS_RATE_LIMIT_PER_5_MINUTES),
        // The list files are whatever is not the index and not a single bill. Written that way round because S3 also
        // finds a file by other spellings of its path, which a rule on the file names would let through.
        rateLimitRule('PublicBillFilesRateLimitRule', 1, PUBLIC_BILL_FILES_RATE_LIMIT_PER_5_MINUTES, {
          notStatement: {
            statement: {
              orStatement: { statements: [pathMatches('EXACTLY', PUBLIC_BILLS_INDEX_PATH), pathMatches('STARTS_WITH', '/public/')] },
            },
          },
        }),
      ],
    });

    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'PublicBillsHostedZone', props.hostedZone);
    const securityHeadersBehavior: cloudfront.ResponseSecurityHeadersBehavior = {
      contentTypeOptions: { override: true },
      strictTransportSecurity: { accessControlMaxAge: cdk.Duration.days(365), includeSubdomains: false, override: true },
    };
    const distribution = new cloudfront.Distribution(this, 'PublicBillsDistribution', {
      comment: 'Public bill files, for the app without an account and the website. No logs, on purpose.',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      webAclId: webAcl.attrArn,
      domainNames: [props.domainName],
      certificate: new certificatemanager.Certificate(this, 'PublicBillsCertificate', {
        domainName: props.domainName,
        validation: certificatemanager.CertificateValidation.fromDns(zone),
      }),
      // No enableLogging and no logBucket (the class comment says why).
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(filesBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        // Follows each object's Cache-Control: 5 minutes for the index, a year for the files.
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        // Stored compressed: a Congress's file is over the 10 MB that CloudFront compresses.
        compress: false,
        responseHeadersPolicy: new cloudfront.ResponseHeadersPolicy(this, 'PublicBillsFilesHeadersPolicy', {
          comment: 'Public bill files: only pages of the project website may read them from a browser',
          corsBehavior: {
            accessControlAllowOrigins: props.websiteDomainNames.map((name) => `https://${name}`),
            accessControlAllowMethods: ['GET', 'HEAD'],
            accessControlAllowHeaders: ['*'],
            accessControlAllowCredentials: false,
            originOverride: true,
          },
          securityHeadersBehavior,
        }),
      },
      additionalBehaviors: {
        'public/*': {
          origin: new origins.RestApiOrigin(props.userApi, {
            originPath: `/${props.userApi.deploymentStage.stageName}`,
            customHeaders: { 'x-api-key': originApiKeyValue },
          }),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: new cloudfront.CachePolicy(this, 'PublicBillsApiCachePolicy', {
            minTtl: cdk.Duration.seconds(0),
            defaultTtl: cdk.Duration.minutes(5),
            maxTtl: cdk.Duration.minutes(5),
            // What is in the key is also what is sent on, so no other parameter can reach the API.
            queryStringBehavior: cloudfront.CacheQueryStringBehavior.allowList(...SHARE_PUBLIC_API_QUERY_STRINGS),
            enableAcceptEncodingBrotli: true,
            enableAcceptEncodingGzip: true,
          }),
          compress: true,
          // No cross-origin access: only the app asks here for single bills, and the website has its own route.
          responseHeadersPolicy: new cloudfront.ResponseHeadersPolicy(this, 'PublicBillsApiHeadersPolicy', {
            comment: 'Single bills at the public bills address',
            securityHeadersBehavior,
          }),
        },
      },
    });

    const target = route53.RecordTarget.fromAlias(new route53Targets.CloudFrontTarget(distribution));
    new route53.ARecord(this, 'PublicBillsAliasRecord', { zone, recordName: props.domainName, target });
    new route53.AaaaRecord(this, 'PublicBillsAliasRecordIpv6', { zone, recordName: props.domainName, target });

    // ── Alarms (the routine topic; neither pages) ────────────────────────────

    const lastCheckedHours = PUBLIC_BILLS_LAST_CHECKED_MAX_AGE_MINUTES / 60;
    const alarms = [
      new cloudwatch.Alarm(this, 'PublicBillsLastCheckedStaleAlarm', {
        alarmName: 'Billboard-PublicBills-LastCheckedStale',
        alarmDescription: `The public bill files say the bill list was last checked more than ${lastCheckedHours} hours ago (LastCheckedAgeMinutes), or PublishPublicBills has not finished a run for ${lastCheckedHours} hours. Browse and the website's Where bills stand page then show an old list, with its time. If Billboard-Freshness-BillsManifestSnapshot is in ALARM too, PublishBillsManifest has stopped. If not, check /aws/lambda/PublishPublicBills, the PublishPublicBillsSchedule (every 30 minutes) and ScheduledJobFailures. The signed-in app reads only the House's weekly lists there, which say themselves until when they may be shown.`,
        metric: new cloudwatch.Metric({
          namespace: PUBLIC_BILLS_METRIC_NAMESPACE,
          metricName: 'LastCheckedAgeMinutes',
          statistic: 'Maximum',
          period: cdk.Duration.hours(lastCheckedHours),
        }),
        threshold: PUBLIC_BILLS_LAST_CHECKED_MAX_AGE_MINUTES,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
      }),
      new cloudwatch.Alarm(this, 'PublicBillsDataSentAlarm', {
        alarmName: 'Billboard-PublicBills-DataSent',
        alarmDescription: `The public bills address sent ${PUBLIC_BILLS_DAILY_BYTES_ALARM_THRESHOLD / 1e9} GB or more in the last 24 hours. The first 1 TB a month is free (about 33 GB a day), then it costs money. One address downloading the largest file at the firewall's limit all day takes about 25 GB. No log says who it is, on purpose: look at the BlockedRequests metric of PublicBillFilesRateLimitRule, lower PUBLIC_BILL_FILES_RATE_LIMIT_PER_5_MINUTES (infra/lib/config/abuse-limits.ts), or in an emergency disable the distribution, which stops Browse, the website's list and the lines from the House's weekly lists, and nothing else.`,
        metric: new cloudwatch.Metric({
          namespace: 'AWS/CloudFront',
          metricName: 'BytesDownloaded',
          dimensionsMap: { DistributionId: distribution.distributionId, Region: 'Global' },
          statistic: 'Sum',
          period: cdk.Duration.days(1),
        }),
        threshold: PUBLIC_BILLS_DAILY_BYTES_ALARM_THRESHOLD,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    ];
    alarms.forEach((alarm) => alarm.addAlarmAction(new cloudwatchActions.SnsAction(alarmTopicFromName(this))));

    new cdk.CfnOutput(this, 'PublicBillsIndexUrl', {
      value: `https://${props.domainName}${PUBLIC_BILLS_INDEX_PATH}`,
      description: 'The index of the public bill files',
    });
  }
}
