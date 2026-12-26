import { emailKeyFor } from "../handlers/preSignUp/emailPolicy";
import type { AppleIdentity } from "../shared/appleSignIn/identityToken";
import { OneTimeCodes, accountHolder, newCode } from "../shared/appleSignIn/oneTimeCodes";
import {
  APPLE_TICKET_METADATA_KEY,
  answerFor,
  appleIdKeyFor,
  checkConnectTicket,
  checkSignInTicket,
  checkSignUpTicket,
  emailHolder,
  emailSpellings,
  type AccountsFound,
} from "../shared/appleSignIn/tickets";
import { FakeCodeTable, NOW, OTHER_PERSON, PERSON, SALT } from "./fixtures/appleSignIn";

const EMAIL = "Reader@mail.example";
const PERSON_KEY = appleIdKeyFor(PERSON, SALT);
const identity: AppleIdentity = { appleId: PERSON, email: EMAIL, emailIsHidden: false };
const accepted = { result: "accept", appleIdKey: PERSON_KEY };

let table: FakeCodeTable;
let codes: OneTimeCodes;

beforeEach(() => {
  table = new FakeCodeTable();
  codes = new OneTimeCodes("AppleSignIn", table);
});

const later = (seconds: number): Date => new Date(NOW.getTime() + seconds * 1000);

/** The ticket this person gets, made the way the start route will make it. */
const ticketFor = async (accounts: Partial<AccountsFound>, person: AppleIdentity = identity): Promise<string> => {
  const given = answerFor(person, { connected: null, sameEmail: null, ...accounts }, SALT);
  if (given.answer === "email_needed") throw new Error("no ticket");
  const { code } = await codes.create({ ...given.ticket, appleIdKey: appleIdKeyFor(person.appleId, SALT), now: NOW });
  return code;
};

const signUp = (ticket: unknown, changes: Partial<Parameters<typeof checkSignUpTicket>[0]> = {}) =>
  checkSignUpTicket(
    {
      clientMetadata: { [APPLE_TICKET_METADATA_KEY]: ticket },
      email: EMAIL,
      accountId: "new-account",
      salt: SALT,
      now: later(1),
      ...changes,
    },
    codes,
  );

const signIn = (ticket: unknown, changes: Partial<Parameters<typeof checkSignInTicket>[0]> = {}) =>
  checkSignInTicket({ ticket, accountId: "account-1", attemptId: "attempt-1", now: later(1), ...changes }, codes);

const connect = (ticket: unknown, changes: Partial<Parameters<typeof checkConnectTicket>[0]> = {}) =>
  checkConnectTicket({ ticket, accountId: "account-1", requestId: "request-1", now: later(1), ...changes }, codes);

describe("which ticket an Apple answer earns", () => {
  it("known: opens the account connected to this Apple ID", () => {
    expect(answerFor(identity, { connected: "account-1", sameEmail: null }, SALT)).toEqual({
      answer: "known",
      ticket: { purpose: "sign_in", boundTo: "ACCOUNT#account-1" },
    });
  });

  it("goes by Apple's ID, never the email: another account with that address changes nothing", () => {
    expect(answerFor(identity, { connected: "account-1", sameEmail: "account-2" }, SALT)).toMatchObject({
      answer: "known",
      ticket: { boundTo: "ACCOUNT#account-1" },
    });
    expect(answerFor({ ...identity, email: null }, { connected: "account-1", sameEmail: null }, SALT)).toMatchObject({
      answer: "known",
    });
  });

  it("new: may confirm the address Apple verified, a hidden one too", () => {
    const hidden = { ...identity, emailIsHidden: true };
    for (const person of [identity, hidden]) {
      expect(answerFor(person, { connected: null, sameEmail: null }, SALT)).toEqual({
        answer: "new",
        ticket: { purpose: "sign_up", boundTo: emailHolder(EMAIL, SALT) },
      });
    }
  });

  it("email in use: never signs in to that account, only lets its holder connect", () => {
    expect(answerFor(identity, { connected: null, sameEmail: "account-2" }, SALT)).toEqual({
      answer: "email_in_use",
      ticket: { purpose: "connect", boundTo: "ACCOUNT#account-2" },
    });
  });

  it("is looked up as Apple wrote the address and in small letters, and in no other way", () => {
    expect(emailSpellings("Reader+1@Mail.example")).toEqual(["Reader+1@Mail.example", "reader+1@mail.example"]);
    expect(emailSpellings("reader@mail.example")).toEqual(["reader@mail.example"]);
    // The Kelvin sign again: it must not find the account of the ordinary k.
    expect(emailSpellings("\u212Aate@mail.example")).toEqual(["\u212Aate@mail.example"]);
  });

  it("gives a new person no ticket without a verified address", () => {
    expect(answerFor({ ...identity, email: null }, { connected: null, sameEmail: null }, SALT)).toEqual({
      answer: "email_needed",
    });
  });
});

describe("what is stored", () => {
  it("is neither the Apple ID nor the address nor the ticket", async () => {
    const ticket = await ticketFor({});
    const stored = JSON.stringify([...table.rows]).toLowerCase();
    for (const secret of [PERSON, EMAIL.toLowerCase(), "mail.example", ticket.toLowerCase()]) {
      expect(stored).not.toContain(secret);
    }
  });

  it("depends on the salt and the person, and never equals the sign-up filter's key for the same text", () => {
    expect(PERSON_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(appleIdKeyFor(PERSON, "other-salt")).not.toBe(PERSON_KEY);
    expect(appleIdKeyFor(OTHER_PERSON, SALT)).not.toBe(PERSON_KEY);
    const address = EMAIL.toLowerCase();
    expect(emailHolder(address, SALT)).not.toContain(emailKeyFor(address, SALT));
    expect(() => appleIdKeyFor(PERSON, "")).toThrow("salt");
    expect(() => emailHolder(EMAIL, "")).toThrow("salt");
  });
});

describe("signing up", () => {
  it.each([[undefined], [null], [{}], [{ billboardAppAttest: "v1.u" }]])(
    "is as today without a ticket, and reads nothing (%j)",
    async (clientMetadata) => {
      expect(await signUp(undefined, { clientMetadata })).toEqual({ result: "no_ticket" });
      expect(table.inputs).toHaveLength(0);
    },
  );

  it("confirms the address the ticket was made for", async () => {
    expect(await signUp(await ticketFor({}))).toEqual(accepted);
  });

  it("takes the address in other capitals", async () => {
    expect(await signUp(await ticketFor({}), { email: "rEADER@MAIL.example" })).toEqual(accepted);
  });

  it.each([
    ["another person's address", "someone@mail.example"],
    ["a +tag", "Reader+1@mail.example"],
    ["a dot", "Read.er@mail.example"],
    ["another domain", "Reader@mail.test"],
    ["a space", "Reader@mail.example "],
    ["nothing", ""],
  ])("refuses the ticket for %s", async (_name, email) => {
    expect(await signUp(await ticketFor({}), { email })).toEqual({ result: "refuse", reason: "wrong_holder" });
  });

  it("does not take a letter that only looks right once lowered", async () => {
    // U+212A, the Kelvin sign, lowers to an ordinary k.
    const lookalike = "\u212Aate@mail.example";
    expect(lookalike.toLowerCase()).toBe("kate@mail.example");
    const ticket = await ticketFor({}, { ...identity, email: lookalike });
    expect(await signUp(ticket, { email: "kate@mail.example" })).toEqual({ result: "refuse", reason: "wrong_holder" });
  });

  it.each<[string, unknown]>([
    ["made up", newCode()],
    ["empty", ""],
    ["null", null],
    ["a number", 7],
    ["true", true],
  ])("never confirms with a ticket that is %s, and never treats it as none", async (_name, ticket) => {
    expect(await signUp(ticket)).toEqual({ result: "refuse", reason: "unknown" });
  });

  it("works once: a second account is refused, and Cognito asking twice for the same one is not", async () => {
    const ticket = await ticketFor({});
    expect(await signUp(ticket)).toEqual(accepted);
    expect(await signUp(ticket, { now: later(4) })).toEqual(accepted);
    expect(await signUp(ticket, { accountId: "second-account" })).toEqual({ result: "refuse", reason: "used" });
  });

  it("is refused after five minutes", async () => {
    expect(await signUp(await ticketFor({}), { now: later(300) })).toEqual({ result: "refuse", reason: "expired" });
  });

  it("is refused, never waved through, when our own side fails", async () => {
    const ticket = await ticketFor({});
    table.failWith = new Error("throttled");
    expect(await signUp(ticket)).toEqual({ result: "refuse", reason: "error" });
    expect(await signUp(ticket, { salt: "" })).toEqual({ result: "refuse", reason: "error" });
    expect(await signUp(ticket, { accountId: "" })).toEqual({ result: "refuse", reason: "error" });
    expect(await signUp(ticket)).toEqual(accepted);
  });
});

describe("signing in", () => {
  it("opens the connected account, once", async () => {
    const ticket = await ticketFor({ connected: "account-1" });
    expect(await signIn(ticket)).toEqual(accepted);
    expect(await signIn(ticket)).toEqual(accepted);
    expect(await signIn(ticket, { attemptId: "attempt-2" })).toEqual({ result: "refuse", reason: "used" });
  });

  it("opens no other account", async () => {
    const ticket = await ticketFor({ connected: "account-1" });
    expect(await signIn(ticket, { accountId: "account-2" })).toEqual({ result: "refuse", reason: "wrong_holder" });
  });

  it.each([undefined, null, "", "password", newCode()])("refuses %j", async (ticket) => {
    expect(await signIn(ticket)).toEqual({ result: "refuse", reason: "unknown" });
  });

  it("refuses when a step does not name its account or its attempt, or the table fails", async () => {
    const ticket = await ticketFor({ connected: "account-1" });
    expect(await signIn(ticket, { accountId: "" })).toEqual({ result: "refuse", reason: "error" });
    expect(await signIn(ticket, { attemptId: "" })).toEqual({ result: "refuse", reason: "error" });
    table.failWith = new Error("throttled");
    expect(await signIn(ticket)).toEqual({ result: "refuse", reason: "error" });
  });

  it("refuses a ticket that does not say whose it is", async () => {
    const { code } = await codes.create({ purpose: "sign_in", boundTo: accountHolder("account-1"), now: NOW });
    expect(await signIn(code)).toEqual({ result: "refuse", reason: "error" });
  });
});

describe("connecting", () => {
  it("works for the account with that address, for one of two taps", async () => {
    const ticket = await ticketFor({ sameEmail: "account-1" });
    const taps = await Promise.all([connect(ticket), connect(ticket, { requestId: "request-2" })]);
    expect(taps).toEqual([accepted, { result: "refuse", reason: "used" }]);
  });

  it("refuses another account, another Apple Account, and a call without its request", async () => {
    const ticket = await ticketFor({ sameEmail: "account-1" });
    expect(await connect(ticket, { accountId: "account-2" })).toEqual({ result: "refuse", reason: "wrong_holder" });
    expect(await connect(ticket, { appleIdKey: appleIdKeyFor(OTHER_PERSON, SALT) })).toEqual({
      result: "refuse",
      reason: "other_person",
    });
    expect(await connect(ticket, { requestId: "" })).toEqual({ result: "refuse", reason: "error" });
    expect(await connect(ticket, { appleIdKey: PERSON_KEY })).toEqual(accepted);
  });
});

describe("no ticket does another's work", () => {
  const steps = { sign_in: signIn, sign_up: signUp, connect } as const;
  const made = {
    sign_in: () => ticketFor({ connected: "account-1" }),
    sign_up: () => ticketFor({}),
    connect: () => ticketFor({ sameEmail: "account-1" }),
  } as const;
  const kinds = Object.keys(steps) as (keyof typeof steps)[];

  it.each(kinds.flatMap((kind) => kinds.map((step) => [kind, step] as const)))(
    "a %s ticket at the %s step",
    async (kind, step) => {
      const expected = kind === step ? accepted : { result: "refuse", reason: "wrong_purpose" };
      expect(await steps[step](await made[kind]())).toEqual(expected);
    },
  );
});
