#!/usr/bin/env node
/**
 * The Sign in with Apple trial, an app of its own (README.md, "The Sign in with Apple trial"). Run it only through
 * scripts/apple-sign-in-trial.sh. The production app, bin/billboard-infra.ts, does not know it exists, so
 * `cdk deploy --all` there can never create, change or delete it.
 */
import * as cdk from 'aws-cdk-lib';
import { CHECKS_JOINED } from '../../services/src/trials/appleSignIn/joined';
import { APPLE_SIGN_IN_TRIAL_STACK_NAME, AppleSignInTrialStack } from '../lib/stacks/apple-sign-in-trial';

const app = new cdk.App();

/** A switch that must be spelled out: a typo stops the build, and never quietly means off. */
const readSwitch = (name: string, otherwise: boolean): boolean => {
  const value: unknown = app.node.tryGetContext(name) ?? (otherwise ? 'on' : 'off');
  if (value !== 'on' && value !== 'off') throw new Error(`${name} must be on or off`);
  return value === 'on';
};

if (!CHECKS_JOINED) {
  throw new Error('The trial cannot run yet: join the real checks first (services/src/trials/appleSignIn/checks.ts).');
}

new AppleSignInTrialStack(app, APPLE_SIGN_IN_TRIAL_STACK_NAME, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
  testAppId: String(app.node.tryGetContext('testAppId') ?? ''),
  appleSteps: readSwitch('appleSteps', true),
  signUpStep: readSwitch('signUpStep', true),
  realSender: readSwitch('realSender', false),
});
