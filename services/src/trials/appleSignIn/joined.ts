/**
 * Whether checks.ts holds the real checks yet. Until it does, infra/bin/apple-sign-in-trial.ts refuses to build the
 * trial. In a file of its own so that the CDK app can read it without compiling the services code.
 */
export const CHECKS_JOINED: boolean = false;
