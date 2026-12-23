/**
 * The Sign in with Apple trial (lib/stacks/apple-sign-in-trial.ts): the production app and its deploy cannot create it,
 * it takes nothing of production's, its user pool is production's in everything the trial tests, its switches change
 * the pool in place, and removing it leaves nothing behind. The operator script is run with stand-ins for the AWS and
 * CDK command lines.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { ACCOUNT_EMAIL_FROM, EMAIL_DOMAIN, SES_CONFIGURATION_SET_NAME } from '../lib/config/email-constants';
import { APNS_BUNDLE_ID } from '../lib/config/notification-service-constants';
import {
  APPLE_SIGN_IN_TRIAL_ASSET_PREFIX,
  APPLE_SIGN_IN_TRIAL_KEY_SECRET_NAME,
  APPLE_SIGN_IN_TRIAL_NAME,
  APPLE_SIGN_IN_TRIAL_STACK_NAME,
  AppleSignInTrialStack,
  type AppleSignInTrialStackProps,
} from '../lib/stacks/apple-sign-in-trial';
import { type Json, synthesizeApp, synthesizedAppManifest } from './helpers/synth-app';
import { readWorkflow } from './helpers/workflow-text';

const infraRoot = join(__dirname, '..');
const read = (file: string): string => readFileSync(join(infraRoot, file), 'utf8');

const NORMAL = { testAppId: 'test.app.example', appleSteps: true, signUpStep: true, realSender: false };

/**
 * With cdk.json's context, which the CDK command line hands to any app run from this directory. The two functions are
 * compiled only when asked: it takes a second or more each time, and only the uploads test looks at the result.
 */
const synthTrial = (changes: Partial<AppleSignInTrialStackProps> = {}, { compiled = false } = {}) => {
  const app = new cdk.App({
    context: { ...JSON.parse(read('cdk.json')).context, ...(compiled ? {} : { 'aws:cdk:bundling-stacks': [] }) },
  });
  const stack = new AppleSignInTrialStack(app, APPLE_SIGN_IN_TRIAL_STACK_NAME, {
    env: { account: '111122223333', region: 'us-east-1' },
    ...NORMAL,
    ...changes,
  });
  const template = Template.fromStack(stack).toJSON() as Json;
  return { template, resources: template.Resources as Record<string, Json>, directory: app.outdir };
};
type Trial = ReturnType<typeof synthTrial>;

const ofType = (resources: Record<string, Json>, type: string): Array<[string, Json]> =>
  Object.entries(resources).filter(([, resource]) => resource.Type === type);
const only = (resources: Record<string, Json>, type: string): [string, Json] => {
  const found = ofType(resources, type);
  expect({ type, count: found.length }).toEqual({ type, count: 1 });
  return found[0];
};
const propertiesOf = (trial: Trial, type: string): Json => only(trial.resources, type)[1].Properties;

const trial = synthTrial();
const compiledTrial = synthTrial({}, { compiled: true });
const production = synthesizeApp();

describe('the normal deploy cannot create the trial', () => {
  test('the production app has the same 15 stacks and no word of it', () => {
    expect(production.map((stack) => stack.name).sort()).toEqual([
      'AggregateDataStoreStack',
      'AnalyticsServiceStack',
      'CongressIntegrationServiceStack',
      'CongressStoreStack',
      'EmailStack',
      'GitHubOidcStack',
      'MonitoringStack',
      'NotificationServiceStack',
      'PriorityServiceStack',
      'SecurityBaselineStack',
      'ShareSiteStack',
      'SharedInfraStack',
      'SummarizerServiceStack',
      'UserAPIServiceStack',
      'UserStoreStack',
    ]);
    expect(JSON.stringify(production) + synthesizedAppManifest()).not.toMatch(/apple-?sign-?in-?trial/i);
  });

  test('nothing the deploy runs or reads mentions it: the entry point, cdk.json, the npm scripts, the workflows', () => {
    expect(JSON.parse(read('cdk.json')).app).toBe('npx ts-node --prefer-ts-exts bin/billboard-infra.ts');
    for (const file of ['cdk.json', 'bin/billboard-infra.ts', 'package.json', '../package.json']) {
      expect({ file, mentions: /apple-?sign-?in/i.test(read(file)) }).toEqual({ file, mentions: false });
    }
    for (const workflow of ['deploy.yml', 'pr.yml']) expect(readWorkflow(workflow)).not.toMatch(/apple|--app (?!cdk\.out)/i);
  });

  test('its functions are not handlers, so no Lambda release carries them', () => {
    expect(readdirSync(join(infraRoot, '../services/src/handlers')).filter((name) => /apple|trial/i.test(name))).toEqual([]);
  });

  test('its own app builds nothing until the real checks are joined', () => {
    expect(() => jest.isolateModules(() => require('../bin/apple-sign-in-trial'))).toThrow('join the real checks first');
  });
});

describe('the trial takes nothing of production', () => {
  /** Fixed names of production's resources, from its own templates. */
  const productionNames = new Set(
    production.flatMap((stack) =>
      Object.values((stack.template.Resources ?? {}) as Record<string, Json>).flatMap(({ Properties = {} }) =>
        ['TableName', 'FunctionName', 'BucketName', 'QueueName', 'UserPoolName', 'ClientName', 'RoleName', 'LogGroupName', 'Name']
          .map((key) => Properties[key] as unknown)
          .filter((name): name is string => typeof name === 'string'),
      ),
    ),
  );

  test('no name of its own is one of production\'s, and it reads no export, parameter or other secret', () => {
    expect(productionNames.size).toBeGreaterThan(100);
    const text = JSON.stringify(trial.template);
    expect([...text.matchAll(/"((?:\/aws\/lambda\/)?AppleSignInTrial\w*)"/g)].filter(([, name]) => productionNames.has(name))).toEqual([]);
    expect(text).not.toMatch(/Fn::ImportValue|resolve:ssm:\/billboard|resolve:secretsmanager/);
    expect(text.match(/Billboard\/\w+/g)?.every((name) => name === APPLE_SIGN_IN_TRIAL_KEY_SECRET_NAME)).toBe(true);
    // The one parameter any CDK stack has: the version of the account's bootstrap.
    expect(Object.keys(trial.template.Parameters)).toEqual(['BootstrapVersion']);
    expect(ofType(trial.resources, 'AWS::SecretsManager::Secret')).toEqual([]);
  });

  test('each function reaches only the trial\'s own table, pool and log, and only the API reads the test key', () => {
    const [poolId] = only(trial.resources, 'AWS::Cognito::UserPool');
    const [tableId] = only(trial.resources, 'AWS::DynamoDB::Table');
    const grants = Object.fromEntries(
      ofType(trial.resources, 'AWS::IAM::Policy').map(([, { Properties }]) => [
        Properties.Roles[0].Ref.replace(/Role.*/, ''),
        Properties.PolicyDocument.Statement.map((statement: Json) => {
          expect(statement.Effect).toBe('Allow');
          const resource = JSON.stringify(statement.Resource);
          const where = resource.includes(tableId) ? 'table' : resource.includes(poolId) ? 'pool' : resource;
          return [[statement.Action].flat().sort(), where.replace(/.*(LogGroup).*/, 'log').replace(/.*secret:(.*?)".*/, '$1')];
        }),
      ]),
    );
    const log = [['logs:CreateLogStream', 'logs:PutLogEvents'], 'log'];
    expect(grants).toEqual({
      Steps: [log, [['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'], 'table']],
      Api: [
        log,
        [['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'], 'table'],
        [['cognito-idp:AdminDeleteUser', 'cognito-idp:AdminGetUser'], 'pool'],
        [['secretsmanager:GetSecretValue'], `${APPLE_SIGN_IN_TRIAL_KEY_SECRET_NAME}-??????`],
      ],
    });
    for (const [, role] of ofType(trial.resources, 'AWS::IAM::Role')) {
      expect(role.Properties).not.toHaveProperty('ManagedPolicyArns');
      expect(role.Properties).not.toHaveProperty('Policies');
    }
  });

  test('the real sender is used only when asked for, and nothing else changes with it', () => {
    expect(propertiesOf(trial, 'AWS::Cognito::UserPool').EmailConfiguration).toEqual({ EmailSendingAccount: 'COGNITO_DEFAULT' });
    expect(JSON.stringify(trial.template)).not.toContain(EMAIL_DOMAIN);
    const real = synthTrial({ realSender: true });
    const pool = propertiesOf(real, 'AWS::Cognito::UserPool');
    expect(pool.EmailConfiguration).toMatchObject({
      EmailSendingAccount: 'DEVELOPER',
      From: ACCOUNT_EMAIL_FROM,
      ConfigurationSet: SES_CONFIGURATION_SET_NAME,
    });
    pool.EmailConfiguration = propertiesOf(trial, 'AWS::Cognito::UserPool').EmailConfiguration;
    expect(real.template).toEqual(trial.template);
  });

  test('its open routes are slowed to a handful of requests a second, and the account routes need a sign-in', () => {
    expect(propertiesOf(trial, 'AWS::ApiGatewayV2::Stage').DefaultRouteSettings).toEqual({
      ThrottlingRateLimit: 5,
      ThrottlingBurstLimit: 10,
    });
    const routes = ofType(trial.resources, 'AWS::ApiGatewayV2::Route').map(([, { Properties }]) => [
      Properties.RouteKey,
      Properties.AuthorizationType,
    ]);
    expect(Object.fromEntries(routes)).toEqual({
      'POST /apple/request': 'NONE',
      'POST /apple/answer': 'NONE',
      'POST /apple/notices': 'NONE',
      'GET /account': 'JWT',
      'DELETE /account': 'JWT',
    });
  });

  test('the real app\'s bundle ID is refused, and so is text that is not one', () => {
    for (const testAppId of [APNS_BUNDLE_ID, '', 'app', 'a b.c', 'a.b;c']) {
      expect(() => synthTrial({ testAppId })).toThrow('testAppId');
    }
  });
});

describe('the pool behaves like production\'s', () => {
  const [, { Properties: productionPool }] = only(
    production.find(({ name }) => name === 'UserAPIServiceStack')!.template.Resources,
    'AWS::Cognito::UserPool',
  );
  const productionClient = ofType(
    production.find(({ name }) => name === 'UserAPIServiceStack')!.template.Resources,
    'AWS::Cognito::UserPoolClient',
  ).find(([, { Properties }]) => Properties.ClientName === 'BillboardUserPoolClient')![1].Properties;
  const { UserPoolTags: _tags, ...withoutTags } = productionPool;

  test('every setting is the same but its name, its protection and the steps, with the real sender on', () => {
    const { UserPoolTags: _trialTags, LambdaConfig, ...pool } = propertiesOf(synthTrial({ realSender: true }), 'AWS::Cognito::UserPool');
    const { LambdaConfig: _steps, ...expected } = withoutTags;
    expect(Object.keys(LambdaConfig).sort()).toEqual([
      'CreateAuthChallenge',
      'DefineAuthChallenge',
      'PreSignUp',
      'VerifyAuthChallengeResponse',
    ]);
    expect(pool).toEqual({ ...expected, UserPoolName: APPLE_SIGN_IN_TRIAL_NAME, DeletionProtection: 'INACTIVE' });
  });

  test('before the steps are on, the app\'s client is production\'s and no step is attached', () => {
    const off = synthTrial({ appleSteps: false });
    expect(propertiesOf(off, 'AWS::Cognito::UserPool')).not.toHaveProperty('LambdaConfig');
    const { UserPoolId: _pool, ClientName: _name, ...expected } = productionClient;
    expect(propertiesOf(off, 'AWS::Cognito::UserPoolClient')).toMatchObject(expected);
    const flows = propertiesOf(trial, 'AWS::Cognito::UserPoolClient').ExplicitAuthFlows as string[];
    expect(flows.filter((flow) => !productionClient.ExplicitAuthFlows.includes(flow))).toEqual(['ALLOW_CUSTOM_AUTH']);
    expect(ofType(off.resources, 'AWS::ApiGatewayV2::Route').map(([, { Properties }]) => Properties.RouteKey).sort()).toEqual([
      'DELETE /account',
      'GET /account',
    ]);
  });

  test('with the sign-up step off, no new Apple account may start and the sign-in steps stay', () => {
    const off = synthTrial({ signUpStep: false });
    expect(Object.keys(propertiesOf(off, 'AWS::Cognito::UserPool').LambdaConfig)).not.toContain('PreSignUp');
    expect(Object.keys(propertiesOf(off, 'AWS::Cognito::UserPool').LambdaConfig)).toHaveLength(3);
    const newAccounts = ({ resources }: Trial) =>
      ofType(resources, 'AWS::Lambda::Function')
        .map(([, { Properties }]) => Properties.Environment.Variables.NEW_APPLE_ACCOUNTS)
        .filter(Boolean);
    expect([newAccounts(trial), newAccounts(off), newAccounts(synthTrial({ appleSteps: false }))]).toEqual([['on'], ['off'], ['off']]);
  });

  test('its steps have the five seconds Cognito waits, and production\'s memory', () => {
    const [, { Properties: productionStep }] = ofType(
      production.find(({ name }) => name === 'UserAPIServiceStack')!.template.Resources,
      'AWS::Lambda::Function',
    ).find(([, { Properties }]) => Properties.FunctionName === 'PreSignUpCheck')!;
    const [, { Properties: steps }] = ofType(trial.resources, 'AWS::Lambda::Function').find(([logicalId]) => logicalId.startsWith('Steps'))!;
    expect([steps.Timeout, steps.MemorySize, steps.Runtime]).toEqual([5, productionStep.MemorySize, productionStep.Runtime]);
    expect(productionStep.Timeout).toBe(5);
  });

  test('no switch replaces the pool, its client or the table', () => {
    // These properties cannot be changed in place; a new logical ID would be a new resource.
    const identity = (candidate: Trial) =>
      ['AWS::Cognito::UserPool', 'AWS::Cognito::UserPoolClient', 'AWS::DynamoDB::Table'].map((type) => {
        const [logicalId, { Properties }] = only(candidate.resources, type);
        const { Schema, UsernameAttributes, AliasAttributes, UsernameConfiguration, GenerateSecret, KeySchema, TableName } = Properties;
        return { logicalId, Schema, UsernameAttributes, AliasAttributes, UsernameConfiguration, GenerateSecret, KeySchema, TableName };
      });
    for (const changes of [{ appleSteps: false }, { signUpStep: false }, { realSender: true }]) {
      expect(identity(synthTrial(changes))).toEqual(identity(trial));
    }
  });
});

describe('removing it leaves nothing', () => {
  test('every resource goes with the stack: nothing is kept, protected or backed up', () => {
    for (const [logicalId, resource] of Object.entries(trial.resources)) {
      for (const policy of ['DeletionPolicy', 'UpdateReplacePolicy']) {
        expect({ logicalId, [policy]: resource[policy] ?? 'Delete' }).toEqual({ logicalId, [policy]: 'Delete' });
      }
    }
    expect(propertiesOf(trial, 'AWS::DynamoDB::Table')).not.toHaveProperty('PointInTimeRecoverySpecification');
    expect(propertiesOf(trial, 'AWS::DynamoDB::Table')).not.toHaveProperty('DeletionProtectionEnabled');
    expect(Object.keys(trial.resources).filter((logicalId) => /LogRetention|CustomResource|Provider/.test(logicalId))).toEqual([]);
    expect(ofType(trial.resources, 'AWS::Lambda::Function').map(([, { Properties }]) => Properties.LoggingConfig)).toEqual(
      ofType(trial.resources, 'AWS::Logs::LogGroup').map(([logicalId]) => ({ LogGroup: { Ref: logicalId } })),
    );
  });

  test('its codes and tokens expire on their own', () => {
    expect(propertiesOf(trial, 'AWS::DynamoDB::Table').TimeToLiveSpecification).toEqual({ AttributeName: 'ttl', Enabled: true });
  });

  test('everything it uploads is under one prefix of the bootstrap bucket: two compiled functions and the template', () => {
    const { directory } = compiledTrial;
    const manifest = JSON.parse(readFileSync(join(directory, `${APPLE_SIGN_IN_TRIAL_STACK_NAME}.assets.json`), 'utf8'));
    const files = Object.values(manifest.files as Record<string, Json>);
    const keys = files.flatMap(({ destinations }) =>
      Object.values(destinations as Record<string, Json>).map(({ objectKey }) => objectKey as string),
    );
    expect(keys).toHaveLength(3);
    expect(keys.filter((key) => !key.startsWith(APPLE_SIGN_IN_TRIAL_ASSET_PREFIX))).toEqual([]);
    expect(manifest.dockerImages).toEqual({});
    const compiled = files.filter(({ source }) => source.packaging === 'zip').map(({ source }) => join(directory, source.path));
    expect(compiled.map((folder) => readdirSync(folder))).toEqual([['index.js'], ['index.js']]);
    // The AWS SDK is inside, as in production's functions, or the trial would time the start of another package.
    for (const folder of compiled) expect(readFileSync(join(folder, 'index.js'), 'utf8')).not.toMatch(/require\("@(aws-sdk|smithy)\//);
  });
});

describe('scripts/apple-sign-in-trial.sh', () => {
  const VERSIONS = '{"Objects": [{"Key": "apple-sign-in-trial/a.zip", "VersionId": "1"}]}';
  /** The listing remove deletes from. The one check makes starts the same and asks for the keys only. */
  const LIST_TO_DELETE = `s3api list-object-versions --bucket assets-bucket --prefix ${APPLE_SIGN_IN_TRIAL_ASSET_PREFIX} --query {Objects`;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'billboard-trial-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs the script with commands that log their arguments and answer from `answers` (a call's start: its output). */
  const run = (args: string[], answers: Record<string, string> = {}, failing = 'nothing') => {
    const log = join(dir, 'calls.log');
    const cases = Object.entries({ 'cloudformation describe-stacks': 'assets-bucket', ...answers })
      .map(([call, output]) => `"${call}"*) printf '%s\\n' '${output}';;`)
      .join('\n');
    for (const name of ['aws', 'npx']) {
      const body = `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> '${log}'\ncase "$*" in\n"${failing}"*) echo denied >&2; exit 254;;\n${cases}\nesac\n`;
      writeFileSync(join(dir, name), body);
      chmodSync(join(dir, name), 0o755);
    }
    const result = spawnSync('bash', [join(infraRoot, 'scripts/apple-sign-in-trial.sh'), ...args], {
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH ?? ''}`, TMPDIR: dir },
    });
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
    return { status: result.status, output: result.stdout + result.stderr, calls };
  };

  test('names what the stack names', () => {
    const script = read('scripts/apple-sign-in-trial.sh');
    expect(script).toContain(`\nname=${APPLE_SIGN_IN_TRIAL_NAME}\nstack="\${name}Stack"\n`);
    expect(APPLE_SIGN_IN_TRIAL_STACK_NAME).toBe(`${APPLE_SIGN_IN_TRIAL_NAME}Stack`);
    expect(script).toContain(`\nkey_secret=${APPLE_SIGN_IN_TRIAL_KEY_SECRET_NAME}\nasset_prefix=${APPLE_SIGN_IN_TRIAL_ASSET_PREFIX}\n`);
  });

  test('create deploys the one stack from its own app, outside cdk.out, and cleans up after itself', () => {
    const { status, calls } = run(['create', 'test.app.example', 'appleSteps=off', 'realSender=on']);
    expect(status).toBe(0);
    expect(calls).toHaveLength(1);
    const [, output] = /--output (\S+)/.exec(calls[0])!;
    expect(calls[0]).toBe(
      `npx cdk deploy AppleSignInTrialStack --app npx ts-node --prefer-ts-exts bin/apple-sign-in-trial.ts --output ${output} ` +
        '-c testAppId=test.app.example -c appleSteps=off -c realSender=on',
    );
    expect(output).not.toContain('cdk.out');
    expect(existsSync(output)).toBe(false);
    expect(run(['create', 'test.app.example']).status).toBe(0);
  });

  test('wrong arguments run nothing', () => {
    for (const args of [
      [],
      ['create'],
      ['create', 'app'],
      ['create', 'appleSteps=off'],
      ['create', 'test.app.example', 'appleSteps=maybe'],
      ['create', 'test.app.example', 'everything=on'],
      ['remove', 'SharedInfraStack'],
      ['check', 'x'],
      ['delete'],
    ]) {
      expect({ args, ...run(args) }).toMatchObject({ args, status: 2, calls: [] });
    }
  });

  test('remove deletes the stack, then every version of the uploads, then the key, and checks that nothing is left', () => {
    const { status, output, calls } = run(['remove'], { [LIST_TO_DELETE]: VERSIONS });
    expect(calls.slice(0, 6)).toEqual([
      'aws cloudformation delete-stack --stack-name AppleSignInTrialStack',
      'aws cloudformation wait stack-delete-complete --stack-name AppleSignInTrialStack',
      expect.stringContaining('aws cloudformation describe-stacks --stack-name CDKToolkit '),
      expect.stringContaining(`aws ${LIST_TO_DELETE}`),
      expect.stringContaining(`aws s3api delete-objects --bucket assets-bucket --delete ${VERSIONS} `),
      expect.stringContaining(`aws secretsmanager delete-secret --secret-id ${APPLE_SIGN_IN_TRIAL_KEY_SECRET_NAME} --force-delete-without-recovery `),
    ]);
    // Those three are the only calls that delete.
    expect(calls.filter((call) => /delete/.test(call.split(' ').slice(1, 3).join(' ')))).toHaveLength(3);
    expect(status).toBe(0);
    expect(output).toContain('Nothing of the trial is left');
  });

  test('remove can be run again, and says so when something stays', () => {
    const again = run(['remove'], { [LIST_TO_DELETE]: '{"Objects": []}' });
    expect(again.status).toBe(0);
    expect(again.calls.filter((call) => call.includes('delete-objects'))).toEqual([]);
    expect(run(['remove'], { 'logs describe-log-groups': '/aws/lambda/AppleSignInTrialApi' }).status).toBe(1);
    // What the AWS command line can print for the empty pages of a long listing.
    expect(run(['check'], { 'iam list-roles': 'None\nNone' }).status).toBe(0);
  });

  test('a stack that will not delete stops the removal before anything else goes', () => {
    const { status, calls } = run(['remove'], {}, 'cloudformation wait');
    expect(status).not.toBe(0);
    expect(calls).toHaveLength(2);
  });

  test.each([
    ['cloudformation list-stacks', 'stack'],
    ['cognito-idp list-user-pools', 'user pool'],
    ['dynamodb list-tables', 'table'],
    ['dynamodb list-backups', 'table backup'],
    ['lambda list-functions', 'functions'],
    ['apigatewayv2 get-apis', 'API'],
    ['logs describe-log-groups', 'log groups'],
    ['iam list-roles', 'roles'],
    ['secretsmanager list-secrets', "Apple's test key (if you just removed it, check again in a minute)"],
    ['s3api list-object-versions', 'uploaded code'],
  ])('check finds a leftover through %s, and an error there is not read as nothing', (call, what) => {
    const found = run(['check'], { [call]: 'AppleSignInTrialThing' });
    expect(found).toMatchObject({ status: 1, output: `Still there: ${what}: AppleSignInTrialThing\n` });
    const denied = run(['check'], {}, call);
    expect(denied.status).not.toBe(0);
    expect(denied.output).not.toContain('Nothing of the trial');
  });
});
