import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PUBLIC_BILL_FILES_RATE_LIMIT_PER_5_MINUTES,
  PUBLIC_BILLS_DAILY_BYTES_ALARM_THRESHOLD,
  PUBLIC_BILLS_RATE_LIMIT_PER_5_MINUTES,
  PUBLIC_BILLS_USAGE_PLAN_THROTTLE,
} from '../lib/config/abuse-limits';
import {
  PUBLIC_BILLS_BROWSE_ENABLED,
  PUBLIC_BILLS_DOMAIN_NAME,
  PUBLIC_BILLS_LAST_CHECKED_MAX_AGE_MINUTES,
  PUBLIC_BILLS_METRIC_NAMESPACE,
} from '../lib/config/public-bills-constants';
import { BILL_STORE_BUCKET_NAME } from '../lib/config/congress-store-constants';
import { BILL_PRIORITY_TABLE_PARTITION_KEY } from '../lib/config/priority-service-constants';
import { ALARM_TOPIC_NAME } from '../lib/stacks/helpers/alarm-topic';
import { PublicBillsStack } from '../lib/stacks/public-bills';
import { SharedInfraStack } from '../lib/stacks/shared-infra';
import { UserAPIServiceStack } from '../lib/stacks/user-api-service';
import { type Json, type SynthesizedAppStack, synthesizeApp } from './helpers/synth-app';

// The public bill files' stack, as the real app builds it.
const stacks: SynthesizedAppStack[] = synthesizeApp();
const stackNamed = (name: string): SynthesizedAppStack => stacks.find((stack) => stack.name === name)!;
const resources: Record<string, Json> = stackNamed('PublicBillsStack').template.Resources;
const ofType = (type: string): Array<[string, Json]> =>
  Object.entries(resources).filter(([, resource]) => resource.Type === type);
const only = (type: string): [string, Json] => {
  const found = ofType(type);
  expect(found.map(([id]) => id)).toHaveLength(1);
  return found[0];
};

const distributionConfig = (): Json => only('AWS::CloudFront::Distribution')[1].Properties.DistributionConfig;
const apiBehavior = (): Json => {
  const { CacheBehaviors } = distributionConfig();
  expect(CacheBehaviors).toHaveLength(1);
  return CacheBehaviors[0];
};
const originOf = (behavior: Json): Json =>
  distributionConfig().Origins.find((origin: Json) => origin.Id === behavior.TargetOriginId);

describe('PublicBillsStack', () => {
  // UserAPIServiceStack is close to CloudFormation's 500 resources. This stack borrows its API and its private list, so
  // the proof is that every resource there is the same with and without it. Only outputs may be added, which do not count.
  test('adds no resource to UserAPIServiceStack and changes none', () => {
    const userApiResources = (withPublicBills: boolean): Json => {
      const app = new cdk.App();
      const { lambdaArtifactsBucket } = new SharedInfraStack(app, 'SharedInfraStack');
      const billPriorityTable = new ddb.Table(new cdk.Stack(app, 'Deps'), 'BillPriorityTable', {
        partitionKey: { name: BILL_PRIORITY_TABLE_PARTITION_KEY, type: ddb.AttributeType.STRING },
      });
      const userApiStack = new UserAPIServiceStack(app, 'UserAPIServiceStack', { lambdaArtifactsBucket, billPriorityTable });
      if (withPublicBills) {
        new PublicBillsStack(app, 'PublicBillsStack', {
          lambdaArtifactsBucket,
          userApi: userApiStack.userApi,
          billsManifestSnapshotBucket: userApiStack.billsManifestSnapshotBucket,
          domainName: 'bills.example.com',
          hostedZone: { hostedZoneId: 'Z123456789', zoneName: 'example.com' },
          websiteDomainNames: ['example.com'],
        });
      }
      return Template.fromStack(userApiStack).toJSON().Resources;
    };
    const without = userApiResources(false);
    const withIt = userApiResources(true);
    expect(Object.keys(withIt)).toHaveLength(Object.keys(without).length);
    expect(withIt).toEqual(without);
  });

  test('keeps its files in a private bucket of its own, apart from the website, whose deploys delete what they do not know', () => {
    const [, bucket] = only('AWS::S3::Bucket');
    expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    expect(bucket.DeletionPolicy).toBe('Retain');
    expect(ofType('Custom::CDKBucketDeployment')).toEqual([]);
  });

  describe('the address', () => {
    test('is on our domain, over HTTPS', () => {
      const [certificateId, certificate] = only('AWS::CertificateManager::Certificate');
      expect(certificate.Properties.DomainName).toBe(PUBLIC_BILLS_DOMAIN_NAME);
      expect(distributionConfig()).toMatchObject({
        Aliases: [PUBLIC_BILLS_DOMAIN_NAME],
        ViewerCertificate: { AcmCertificateArn: { Ref: certificateId }, SslSupportMethod: 'sni-only' },
        DefaultCacheBehavior: { ViewerProtocolPolicy: 'redirect-to-https' },
      });
      expect(apiBehavior().ViewerProtocolPolicy).toBe('redirect-to-https');
      expect(ofType('AWS::Route53::RecordSet').map(([, record]) => [record.Properties.Type, record.Properties.Name])).toEqual([
        ['A', `${PUBLIC_BILLS_DOMAIN_NAME}.`],
        ['AAAA', `${PUBLIC_BILLS_DOMAIN_NAME}.`],
      ]);
    });

    // A project decision of 2026-12-22: nobody learns who read which bill.
    test('keeps no record of who asked for what: no access logs, no real-time logs, no firewall logs or samples', () => {
      const config = distributionConfig();
      expect(config.Logging).toBeUndefined();
      [config.DefaultCacheBehavior, apiBehavior()].forEach((behavior) => expect(behavior.RealtimeLogConfigArn).toBeUndefined());
      const text = JSON.stringify(resources);
      expect(text).not.toContain('"SampledRequestsEnabled":true');
      expect(text).not.toMatch(/AWS::WAFv2::LoggingConfiguration|AWS::Logs::Delivery|AWS::CloudFront::RealtimeLogConfig/);
    });

    test('files come from the bucket, compressed as they are stored, and kept as long as their own header says', () => {
      const files = distributionConfig().DefaultCacheBehavior;
      expect(originOf(files).OriginAccessControlId).toBeDefined();
      expect(files.Compress).toBe(false);
      // Managed-CachingOptimized: no query string, cookie or header in the key.
      expect(files.CachePolicyId).toBe('658327ea-f89d-4fab-a63d-7e88639e58f6');
      expect(files.AllowedMethods ?? ['GET', 'HEAD']).toEqual(['GET', 'HEAD']);
    });

    test('web pages of our two website addresses may read the files, and no other site; single bills are for the app only', () => {
      const cors = ofType('AWS::CloudFront::ResponseHeadersPolicy').filter(
        ([, policy]) => policy.Properties.ResponseHeadersPolicyConfig.CorsConfig,
      );
      expect(cors).toHaveLength(1);
      const [corsId, policy] = cors[0];
      expect(policy.Properties.ResponseHeadersPolicyConfig.CorsConfig).toMatchObject({
        AccessControlAllowCredentials: false,
        AccessControlAllowMethods: { Items: ['GET', 'HEAD'] },
        AccessControlAllowOrigins: { Items: ['https://billboard-project.com', 'https://share.billboard-project.com'] },
        OriginOverride: true,
      });
      expect(distributionConfig().DefaultCacheBehavior.ResponseHeadersPolicyId).toEqual({ Ref: corsId });
      expect(apiBehavior().ResponseHeadersPolicyId).not.toEqual({ Ref: corsId });
    });

    test('single bills come from the public API route with a key of this stack and at most 5 minutes in the cache', () => {
      const behavior = apiBehavior();
      expect(behavior.PathPattern).toBe('public/*');
      const [secretId] = only('AWS::SecretsManager::Secret');
      const [header, ...others] = originOf(behavior).OriginCustomHeaders;
      expect(others).toEqual([]);
      expect(header.HeaderName).toBe('x-api-key');
      // A reference to the generated secret, never its value.
      expect(JSON.stringify(header.HeaderValue)).toContain(`{{resolve:secretsmanager:`);
      expect(JSON.stringify(header.HeaderValue)).toContain(JSON.stringify({ Ref: secretId }));
      expect(only('AWS::ApiGateway::ApiKey')[1].Properties.Value).toEqual(header.HeaderValue);

      const [cachePolicyId, cachePolicy] = only('AWS::CloudFront::CachePolicy');
      expect(behavior.CachePolicyId).toEqual({ Ref: cachePolicyId });
      const { DefaultTTL, MaxTTL, ParametersInCacheKeyAndForwardedToOrigin: key } = cachePolicy.Properties.CachePolicyConfig;
      expect([DefaultTTL, MaxTTL]).toEqual([300, 300]);
      expect(key.QueryStringsConfig).toEqual({
        QueryStringBehavior: 'whitelist',
        QueryStrings: ['guid', 'congress', 'type', 'bill_id'],
      });
    });

    test("its readers together get their own speed limit on that route, apart from the website's", () => {
      const [, plan] = only('AWS::ApiGateway::UsagePlan');
      expect(plan.Properties.Throttle).toEqual({
        RateLimit: PUBLIC_BILLS_USAGE_PLAN_THROTTLE.rateLimit,
        BurstLimit: PUBLIC_BILLS_USAGE_PLAN_THROTTLE.burstLimit,
      });
      expect(plan.Properties.ApiStages).toHaveLength(1);
      expect(only('AWS::ApiGateway::UsagePlanKey')[1].Properties.UsagePlanId).toEqual({ Ref: only('AWS::ApiGateway::UsagePlan')[0] });
    });
  });

  test('the firewall limits each address, and the list files more than the rest', () => {
    const [aclId, acl] = only('AWS::WAFv2::WebACL');
    expect(distributionConfig().WebACLId).toEqual({ 'Fn::GetAtt': [aclId, 'Arn'] });
    expect(acl.Properties.Scope).toBe('CLOUDFRONT');
    expect(acl.Properties.DefaultAction).toEqual({ Allow: {} });
    // 429, so the app and the page can tell "too many requests" from a file that is not there.
    const tooMany = { Block: { CustomResponse: { ResponseCode: 429 } } };
    const path = (PositionalConstraint: string, SearchString: string) => ({
      ByteMatchStatement: {
        FieldToMatch: { UriPath: {} },
        PositionalConstraint,
        SearchString,
        TextTransformations: [{ Priority: 0, Type: 'NONE' }],
      },
    });
    expect(acl.Properties.Rules.map(({ Name, Priority, Action, Statement }: Json) => ({ Name, Priority, Action, Statement }))).toEqual([
      {
        Name: 'PublicBillsRateLimitRule',
        Priority: 0,
        Action: tooMany,
        Statement: { RateBasedStatement: { AggregateKeyType: 'IP', Limit: PUBLIC_BILLS_RATE_LIMIT_PER_5_MINUTES } },
      },
      {
        Name: 'PublicBillFilesRateLimitRule',
        Priority: 1,
        Action: tooMany,
        Statement: {
          RateBasedStatement: {
            AggregateKeyType: 'IP',
            Limit: PUBLIC_BILL_FILES_RATE_LIMIT_PER_5_MINUTES,
            // Everything but the index and the single bills, so another spelling of a file's path still counts as one.
            ScopeDownStatement: {
              NotStatement: {
                Statement: { OrStatement: { Statements: [path('EXACTLY', '/v1/index.json'), path('STARTS_WITH', '/public/')] } },
              },
            },
          },
        },
      },
    ]);
  });

  describe('the job', () => {
    const [functionId, fn] = only('AWS::Lambda::Function');

    test('runs every 30 minutes on its prod alias, with no retry of a failed run', () => {
      const [, schedule] = only('AWS::Scheduler::Schedule');
      expect(schedule.Properties).toMatchObject({ ScheduleExpression: 'rate(30 minutes)', State: 'ENABLED' });
      expect(JSON.stringify(schedule.Properties.Target.Arn)).toMatch(/PublishPublicBillsProdAlias/);
      expect(schedule.Properties.Target.RetryPolicy).toEqual({ MaximumEventAgeInSeconds: 1500, MaximumRetryAttempts: 2 });
      expect(only('AWS::Lambda::EventInvokeConfig')[1].Properties.MaximumRetryAttempts).toBe(0);
    });

    test('knows the private list, its last-run file, the House\'s lists and its own bucket, with browsing switched off', () => {
      const [bucketId] = only('AWS::S3::Bucket');
      expect(PUBLIC_BILLS_BROWSE_ENABLED).toBe('false');
      expect(fn.Properties.FunctionName).toBe('PublishPublicBills');
      expect(fn.Properties.Environment.Variables).toEqual({
        MANIFEST_SNAPSHOT_BUCKET: { 'Fn::ImportValue': expect.stringMatching(/BillsManifestSnapshotBucket/) },
        MANIFEST_SNAPSHOT_KEY: 'bills/manifest-v1.json',
        MANIFEST_LAST_RUN_KEY: 'bills/manifest-v1.last-run.json',
        PUBLIC_BILLS_BUCKET: { Ref: bucketId },
        BROWSE_ENABLED: 'false',
        BILL_STORE_BUCKET: BILL_STORE_BUCKET_NAME,
        HOUSE_WEEKLY_LIST_KEY: 'house-weekly-list.json',
      });
    });

    test('may read three private objects, and write only the public files', () => {
      const roleId = fn.Properties.Role['Fn::GetAtt'][0];
      const [bucketId] = only('AWS::S3::Bucket');
      const statements = ofType('AWS::IAM::Policy')
        .filter(([, policy]) => JSON.stringify(policy.Properties.Roles) === JSON.stringify([{ Ref: roleId }]))
        .flatMap(([, policy]) => policy.Properties.PolicyDocument.Statement as Json[])
        .filter(({ Action }) => [Action].flat().some((action: string) => !action.startsWith('xray:')));
      const privateArn = { 'Fn::ImportValue': expect.stringMatching(/BillsManifestSnapshotBucket.*Arn/) };
      const inPrivate = (key: string) => ({ 'Fn::Join': ['', [privateArn, `/${key}`]] });
      const publicArn = { 'Fn::GetAtt': [bucketId, 'Arn'] };
      const billStore = `arn:aws:s3:::${BILL_STORE_BUCKET_NAME}`;
      expect(statements).toEqual([
        {
          Action: 's3:GetObject',
          Effect: 'Allow',
          Resource: [
            `${billStore}/house-weekly-list.json`,
            inPrivate('bills/manifest-v1.json'),
            inPrivate('bills/manifest-v1.last-run.json'),
          ],
        },
        {
          Action: ['s3:DeleteObject', 's3:GetObject', 's3:PutObject'],
          Effect: 'Allow',
          Resource: { 'Fn::Join': ['', [publicArn, '/v1/*']] },
        },
        { Action: 's3:ListBucket', Effect: 'Allow', Resource: [billStore, publicArn, privateArn] },
      ]);
      expect(functionId).toMatch(/^PublishPublicBills/);
    });

    test('writes its metric where the alarm looks', () => {
      const handler = readFileSync(join(__dirname, '../../services/src/handlers/publishPublicBills/index.ts'), 'utf8');
      expect(handler).toContain(`PUBLIC_BILLS_METRIC_NAMESPACE = "${PUBLIC_BILLS_METRIC_NAMESPACE}"`);
      expect(handler).toContain('"LastCheckedAgeMinutes"');
    });
  });

  test('two alarms, to the routine topic only: the list is too old, and too much was sent in a day', () => {
    const named: Record<string, Json> = Object.fromEntries(
      ofType('AWS::CloudWatch::Alarm')
        .filter(([, alarm]) => alarm.Properties.AlarmName)
        .map(([, alarm]) => [alarm.Properties.AlarmName, alarm.Properties]),
    );
    expect(Object.keys(named).sort()).toEqual(['Billboard-PublicBills-DataSent', 'Billboard-PublicBills-LastCheckedStale']);
    expect(named['Billboard-PublicBills-LastCheckedStale']).toMatchObject({
      Namespace: PUBLIC_BILLS_METRIC_NAMESPACE,
      MetricName: 'LastCheckedAgeMinutes',
      Statistic: 'Maximum',
      Period: 7200,
      EvaluationPeriods: 1,
      Threshold: PUBLIC_BILLS_LAST_CHECKED_MAX_AGE_MINUTES,
      ComparisonOperator: 'GreaterThanThreshold',
      TreatMissingData: 'breaching',
    });
    expect(named['Billboard-PublicBills-DataSent']).toMatchObject({
      Namespace: 'AWS/CloudFront',
      MetricName: 'BytesDownloaded',
      Statistic: 'Sum',
      Period: 86400,
      EvaluationPeriods: 1,
      Threshold: PUBLIC_BILLS_DAILY_BYTES_ALARM_THRESHOLD,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
      Dimensions: [
        { Name: 'DistributionId', Value: { Ref: only('AWS::CloudFront::Distribution')[0] } },
        { Name: 'Region', Value: 'Global' },
      ],
    });
    Object.values(named).forEach(({ AlarmActions, OKActions }) => {
      expect(AlarmActions).toEqual([expect.stringMatching(new RegExp(`:${ALARM_TOPIC_NAME}$`))]);
      expect(OKActions).toBeUndefined();
    });
  });
});
