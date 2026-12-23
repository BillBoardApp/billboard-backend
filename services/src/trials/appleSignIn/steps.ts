/**
 * The trial's Cognito steps: sign-up with a ticket, and signing in with one instead of a password. One function
 * answers all four triggers, as the real pre-sign-up function will. It reads only the trial's table and never waits for
 * Apple, because Cognito gives up after five seconds.
 *
 * Environment: TRIAL_TABLE_NAME, TRIAL_SALT.
 */

import { randomUUID } from "node:crypto";
import type {
  Context,
  CreateAuthChallengeTriggerEvent,
  DefineAuthChallengeTriggerEvent,
  PreSignUpTriggerEvent,
  VerifyAuthChallengeResponseTriggerEvent,
} from "aws-lambda";
import { logger } from "../../shared/logger";
import { OneTimeCodes, checkSignInTicket, checkSignUpTicket, emailHolder } from "./checks";
import { requiredEnv } from "./env";
import { TrialTable, trialTableClient } from "./table";

/** What Cognito shows the app as "PreSignUp failed with error <code>." */
export const TICKET_REFUSED_CODE = "APPLE_TICKET_REFUSED";

type StepEvent =
  | PreSignUpTriggerEvent
  | DefineAuthChallengeTriggerEvent
  | CreateAuthChallengeTriggerEvent
  | VerifyAuthChallengeResponseTriggerEvent;

const tableName = requiredEnv("TRIAL_TABLE_NAME");
const salt = requiredEnv("TRIAL_SALT");
const client = trialTableClient();
const table = new TrialTable(tableName, client);
const codes = new OneTimeCodes(tableName, client);

const signUp = async (event: PreSignUpTriggerEvent): Promise<void> => {
  const { clientMetadata, userAttributes } = event.request;
  const email = userAttributes.email ?? "";
  const now = new Date();
  const accountId = event.userName;
  const ticket = await checkSignUpTicket({ clientMetadata, email, accountId, salt, now }, codes);
  logger.info("Trial sign-up", ticket.result === "refuse" ? ticket : { result: ticket.result });
  // An ordinary sign-up goes on as if this step were not here.
  if (ticket.result === "no_ticket") return;
  if (ticket.result === "refuse") throw new Error(TICKET_REFUSED_CODE);
  // Before the account exists. If Cognito then refuses the sign-up, the start route finds nobody behind this
  // connection the next time, and removes it.
  await table.connect({ appleIdKey: ticket.appleIdKey, accountId, emailHolder: emailHolder(email, salt), now });
  event.response.autoConfirmUser = true;
  event.response.autoVerifyEmail = true;
};

/** One question, asked once: anything but a right answer to it, a password step included, ends the sign-in. */
const define = (event: DefineAuthChallengeTriggerEvent): void => {
  const { session, userNotFound } = event.request;
  const [step] = session;
  const passed =
    session.length === 1 && step.challengeName === "CUSTOM_CHALLENGE" && step.challengeResult === true && !userNotFound;
  // An unknown name is asked too, so that it looks the same as a known one.
  const ask = session.length === 0;
  event.response.issueTokens = passed;
  event.response.failAuthentication = !passed && !ask;
  if (ask) event.response.challengeName = "CUSTOM_CHALLENGE";
};

const create = (event: CreateAuthChallengeTriggerEvent): void => {
  event.response.publicChallengeParameters = { answer: "apple_ticket" };
  // Only the next step sees this. It tells Cognito calling that step twice from a second use of the ticket.
  event.response.privateChallengeParameters = { attempt: randomUUID() };
  event.response.challengeMetadata = "APPLE_TICKET";
};

const ticketOpens = async (event: VerifyAuthChallengeResponseTriggerEvent): Promise<boolean> => {
  const { challengeAnswer, privateChallengeParameters, userNotFound } = event.request;
  if (userNotFound) return false;
  const attemptId = privateChallengeParameters?.attempt ?? "";
  const input = { ticket: challengeAnswer, accountId: event.userName, attemptId, now: new Date() };
  const ticket = await checkSignInTicket(input, codes);
  logger.info("Trial sign-in", ticket.result === "refuse" ? ticket : { result: ticket.result });
  if (ticket.result !== "accept") return false;
  // The connection may have been removed, or made to another account, since the ticket.
  return (await table.connectionOf(ticket.appleIdKey))?.accountId === event.userName;
};

const verify = async (event: VerifyAuthChallengeResponseTriggerEvent): Promise<void> => {
  event.response.answerCorrect = await ticketOpens(event).catch((error: unknown) => {
    logger.error("Trial sign-in failed", { error });
    return false;
  });
};

export const handler = async <Event extends StepEvent>(
  event: Event,
  context?: Pick<Context, "awsRequestId">,
): Promise<Event> => {
  logger.resetContext(context);
  switch (event.triggerSource) {
    case "PreSignUp_SignUp":
      await signUp(event);
      break;
    case "DefineAuthChallenge_Authentication":
      define(event);
      break;
    case "CreateAuthChallenge_Authentication":
      create(event);
      break;
    case "VerifyAuthChallengeResponse_Authentication":
      await verify(event);
      break;
    // An account an administrator makes: untouched, as in production.
  }
  return event;
};
