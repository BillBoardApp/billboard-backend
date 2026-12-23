import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpUserPoolAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { LogLevel, NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import {
  ACCOUNT_EMAIL_FROM_ADDRESS,
  ACCOUNT_EMAIL_FROM_NAME,
  ACCOUNT_EMAIL_REPLY_TO,
  EMAIL_DOMAIN,
  SES_CONFIGURATION_SET_NAME,
  VERIFICATION_EMAIL_BODY,
  VERIFICATION_EMAIL_SUBJECT,
} from '../config/email-constants';
import { APNS_BUNDLE_ID } from '../config/notification-service-constants';

/**
 * The Sign in with Apple trial (UX-40): a throwaway user pool, table and API that show, on a real iPhone, whether the
 * planned way in works before any of it goes near production. It is not part of the production app: its own entry
 * point, bin/apple-sign-in-trial.ts, is the only thing that builds it, and only the maintainers run that, by hand
 * (README.md, "The Sign in with Apple trial").
 *
 * - It has no real accounts, and it names nothing of production's: no table, queue, secret, function or stack export.
 *   What it shares is the AWS account itself, with its quotas, and the CDK bootstrap bucket its code passes through.
 *   The one exception is `realSender`, below.
 * - The user pool has production's settings (test/apple-sign-in-trial.test.ts compares the two), so it can be changed
 *   under test the way production's pool would be.
 * - Every resource is deleted with the stack, and every name starts with AppleSignInTrial, so what is left can be
 *   looked for by name (scripts/apple-sign-in-trial.sh).
 */

export const APPLE_SIGN_IN_TRIAL_NAME = 'AppleSignInTrial';
export const APPLE_SIGN_IN_TRIAL_STACK_NAME = 'AppleSignInTrialStack';
/** Made by hand from the test key's .p8 file, in the form of the DeviceCheck key's secret, and deleted by hand. */
export const APPLE_SIGN_IN_TRIAL_KEY_SECRET_NAME = 'Billboard/AppleSignInTrialKey';
/** Where the trial's zips and template go in the CDK bootstrap bucket, so that they can be deleted too. */
export const APPLE_SIGN_IN_TRIAL_ASSET_PREFIX = 'apple-sign-in-trial/';

/** Requests a second for the whole trial API. It is for one or two people, and its routes are open to the internet. */
const RATE_LIMIT = 5;
const BURST_LIMIT = 10;

export interface AppleSignInTrialStackProps extends cdk.StackProps {
  /** The test app's bundle ID. Never the real app's. */
  readonly testAppId: string;
  /** Off: the pool as production's is today. On: the ticket steps too. Turning it on is itself a test: Cognito must
   * change the pool in place, and password sign-in must not notice. */
  readonly appleSteps: boolean;
  /** Off: as when production's sign-up check is switched off. Nothing reads a ticket at sign-up then, so no new Apple
   * account may start, and people already connected can still sign in. */
  readonly signUpStep: boolean;
  /** On: codes come from the real no-reply address, through production's email setup, to test that they reach a hidden
   * address. A bounce then counts against the sender that carries real codes, so it is off but for that test. Off:
   * Cognito's own sender. */
  readonly realSender: boolean;
}

export class AppleSignInTrialStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: AppleSignInTrialStackProps) {
    super(scope, id, {
      ...props,
      description: 'Sign in with Apple trial: no real accounts, safe to delete',
      synthesizer: new cdk.DefaultStackSynthesizer({ bucketPrefix: APPLE_SIGN_IN_TRIAL_ASSET_PREFIX }),
    });
    const { testAppId, appleSteps, signUpStep, realSender } = props;
    if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(testAppId)) throw new Error('testAppId must be a bundle ID');
    if (testAppId === APNS_BUNDLE_ID) throw new Error("testAppId must not be the real app's bundle ID");

    const table = new dynamodb.Table(this, 'Table', {
      tableName: APPLE_SIGN_IN_TRIAL_NAME,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      // No point-in-time recovery: deleting a table that has it leaves a backup behind for 35 days.
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const environment = {
      TRIAL_TABLE_NAME: table.tableName,
      // The random part of the stack's ID, new for each trial. It keeps the trial's hashes from matching any other
      // table's. It is not a secret, and the trial holds nothing that needs one.
      TRIAL_SALT: cdk.Fn.select(2, cdk.Fn.split('/', this.stackId)),
    };

    const steps = this.trialFunction('Steps', { entry: 'steps.ts', timeout: cdk.Duration.seconds(5), environment });
    iam.Grant.addToPrincipal({
      grantee: steps,
      // The conditions of a transaction are part of its PutItem.
      actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
      resourceArns: [table.tableArn],
    });

    const userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: APPLE_SIGN_IN_TRIAL_NAME,
      signInAliases: { email: true },
      selfSignUpEnabled: true,
      email: realSender
        ? cognito.UserPoolEmail.withSES({
            sesRegion: this.region,
            sesVerifiedDomain: EMAIL_DOMAIN,
            fromEmail: ACCOUNT_EMAIL_FROM_ADDRESS,
            fromName: ACCOUNT_EMAIL_FROM_NAME,
            replyTo: ACCOUNT_EMAIL_REPLY_TO,
            configurationSetName: SES_CONFIGURATION_SET_NAME,
          })
        : cognito.UserPoolEmail.withCognito(),
      userVerification: {
        emailSubject: VERIFICATION_EMAIL_SUBJECT,
        emailBody: VERIFICATION_EMAIL_BODY,
        emailStyle: cognito.VerificationEmailStyle.CODE,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { sms: false, otp: true },
      standardAttributes: {
        email: { required: true, mutable: true },
        address: { required: false, mutable: true },
        givenName: { required: false, mutable: true },
        familyName: { required: false, mutable: true },
      },
      customAttributes: {
        state: new cognito.StringAttribute({ mutable: true, maxLen: 2 }),
        district: new cognito.StringAttribute({ mutable: true, maxLen: 16 }),
        politicalParty: new cognito.StringAttribute({ mutable: true, maxLen: 32 }),
      },
      deletionProtection: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    if (appleSteps) {
      if (signUpStep) userPool.addTrigger(cognito.UserPoolOperation.PRE_SIGN_UP, steps);
      userPool.addTrigger(cognito.UserPoolOperation.DEFINE_AUTH_CHALLENGE, steps);
      userPool.addTrigger(cognito.UserPoolOperation.CREATE_AUTH_CHALLENGE, steps);
      userPool.addTrigger(cognito.UserPoolOperation.VERIFY_AUTH_CHALLENGE_RESPONSE, steps);
    }
    const userPoolClient = userPool.addClient('UserPoolClient', {
      userPoolClientName: APPLE_SIGN_IN_TRIAL_NAME,
      authFlows: { userSrp: true, ...(appleSteps ? { custom: true } : {}) },
      disableOAuth: true,
      preventUserExistenceErrors: true,
    });

    const api = this.trialFunction('Api', {
      entry: 'api.ts',
      // Apple's keys, one exchange, Apple's keys again and one revoke, at three seconds each, and our own calls.
      timeout: cdk.Duration.seconds(20),
      environment: {
        ...environment,
        USER_POOL_ID: userPool.userPoolId,
        APPLE_APP_ID: testAppId,
        APPLE_KEY_SECRET_NAME: APPLE_SIGN_IN_TRIAL_KEY_SECRET_NAME,
        NEW_APPLE_ACCOUNTS: appleSteps && signUpStep ? 'on' : 'off',
      },
    });
    iam.Grant.addToPrincipal({
      grantee: api,
      actions: ['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
      resourceArns: [table.tableArn],
    });
    iam.Grant.addToPrincipal({
      grantee: api,
      actions: ['cognito-idp:AdminDeleteUser', 'cognito-idp:AdminGetUser'],
      resourceArns: [userPool.userPoolArn],
    });
    // Only this function reads Apple's key. "-??????" is Secrets Manager's random suffix.
    iam.Grant.addToPrincipal({
      grantee: api,
      actions: ['secretsmanager:GetSecretValue'],
      resourceArns: [
        this.formatArn({
          service: 'secretsmanager',
          resource: 'secret',
          resourceName: `${APPLE_SIGN_IN_TRIAL_KEY_SECRET_NAME}-??????`,
          arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
        }),
      ],
    });

    // An HTTP API, not the REST API production uses: it needs no account-wide logging role, which a REST API would set
    // for production too.
    const httpApi = new apigwv2.HttpApi(this, 'HttpApi', { apiName: APPLE_SIGN_IN_TRIAL_NAME, createDefaultStage: false });
    const stage = new apigwv2.HttpStage(this, 'Stage', {
      httpApi,
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: RATE_LIMIT, burstLimit: BURST_LIMIT },
    });
    const integration = new HttpLambdaIntegration('ApiIntegration', api);
    const signedIn = new HttpUserPoolAuthorizer('SignedIn', userPool, { userPoolClients: [userPoolClient] });
    const { GET, POST, DELETE } = apigwv2.HttpMethod;
    if (appleSteps) {
      httpApi.addRoutes({ path: '/apple/request', methods: [POST], integration });
      httpApi.addRoutes({ path: '/apple/answer', methods: [POST], integration });
      httpApi.addRoutes({ path: '/apple/notices', methods: [POST], integration });
    }
    httpApi.addRoutes({ path: '/account', methods: [GET, DELETE], integration, authorizer: signedIn });

    cdk.Tags.of(this).add('project', 'billboard');
    cdk.Tags.of(this).add('service', APPLE_SIGN_IN_TRIAL_STACK_NAME);

    // What the test app needs, and the address Apple sends its notices to.
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, 'ApiUrl', { value: stage.url });
    new cdk.CfnOutput(this, 'AppleNoticesUrl', { value: `${httpApi.apiEndpoint}/apple/notices` });
  }

  /** One of the two functions, compiled from services/ when the trial is built: neither is in a Lambda release. */
  private trialFunction(
    name: 'Api' | 'Steps',
    options: { entry: string; timeout: cdk.Duration; environment: Record<string, string> },
  ): lambda.Function {
    const functionName = `${APPLE_SIGN_IN_TRIAL_NAME}${name}`;
    const services = path.join(__dirname, '..', '..', '..', 'services');
    const logGroup = new logs.LogGroup(this, `${name}LogGroup`, {
      logGroupName: `/aws/lambda/${functionName}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // Not AWS's basic execution policy: that may create log groups, so a late log line could bring this one back
    // after the stack is gone.
    const role = new iam.Role(this, `${name}Role`, { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    logGroup.grantWrite(role);
    return new NodejsFunction(this, name, {
      functionName,
      logGroup,
      role,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(services, 'src', 'trials', 'appleSignIn', options.entry),
      projectRoot: services,
      depsLockFilePath: path.join(services, 'package-lock.json'),
      memorySize: 256,
      timeout: options.timeout,
      environment: options.environment,
      // With the AWS SDK inside, as in production's functions, so that a cold start here is a fair measure of theirs.
      // The log level leaves out esbuild's size summary, which marks every file over 1 MB.
      bundling: { externalModules: [], logLevel: LogLevel.WARNING },
    });
  }
}
