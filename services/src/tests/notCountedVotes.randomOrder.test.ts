/**
 * Random orders (project decision, 2026-12-23). One account answers its age, votes, changes votes and reasons, changes
 * its answer, verifies an address, picks a district, sends votes late and deletes its data, in thousands of random
 * sequences. The requests overlap: every call of every request waits until the test picks it, so an answer lands between
 * a vote's read of the account and its write, and an address check finishes after the answer changed. While the job is
 * marking votes, the person often says they are 18 or older and votes again: the one race in which it could take out a
 * vote that counts. The queue delivers messages late, twice and out of order, and now and then a call fails, or fails
 * after it was carried out. When everything has settled:
 *
 * - no vote of an account that is under 18 is counted;
 * - no vote cast while the account was under 18 is counted, whatever the answer became since;
 * - a vote the account cast as an adult after its last under-18 answer is counted, so the job never takes one out;
 * - nothing ever turned a vote that was not counted into one that is, except a new vote;
 * - nothing from a home address is on an account that is under 18, and none was ever saved while it was;
 * - the places at an address are exactly those the accounts say they hold, and the dates of address changes are kept;
 * - a deleted account's tombstone holds nothing else.
 *
 * Every function is the real one: SetFeedback, AdultAttestation, DistrictVerification, AccountData, RestampUserVotes.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { applyTestEnv } from "./fixtures/env";
import type { Command, Item } from "./fixtures/resultsWorld";
import {
  loadAccountFunctions,
  loadVoteFunctions,
  strings,
  TABLES,
  VotesDynamo,
  VOTES_ENV,
  type AccountFunctions,
  type VoteFunctions,
} from "./fixtures/votesWorld";

const SEQUENCES = 2_000;
const SECOND = 1_000;
/** The longest a request of the user API runs, and a job: their Lambda timeouts. */
const REQUEST_LIMIT = 10 * SECOND;
const JOB_LIMIT = 60 * SECOND;
/** The longest an account deletion runs. */
const DELETION_LIMIT = 28 * SECOND;
/** How long a failed message stays hidden before the queue delivers it again. */
const RETRY_AFTER = 360 * SECOND;

const USER = "user-1";
const BILLS = ["b1", "b2", "b3", "b4", "b5"];
/** Addresses, and the district each is in. */
const ADDRESSES: Record<string, string> = { "1 Main St": "13", "2 Main St": "13", "3 Elm St": "16" };
const UNDER_18 = "self_reported_under18";
/** What an address, or the network a request came from, leaves on an account. */
const ADDRESS_TRACES = ["resolvedDistrict", "verifiedAddressKey", "verifiedStreetKey", "ipHash"];

/**
 * How often a call of each request fails, and the longest it takes, one of these at random. A deletion that fails
 * halfway leaves votes and an address behind. A slow answer and a slow vote beside a quick job are what an answer's
 * message has to outlast.
 */
const CALLS = {
  vote: { fails: 0.01, takes: [50, 50, 10 * SECOND] },
  answer: { fails: 0.05, takes: [50, 10 * SECOND] },
  district: { fails: 0.01, takes: [50, 50, 10 * SECOND] },
  deletion: { fails: 0.12, takes: [50, 3 * SECOND] },
  job: { fails: 0.04, takes: [20, 20, 20, 3 * SECOND] },
};

/** One request or job under way, or done. */
interface Actor {
  /** It is over by then: its last calls are made at that moment at the latest. */
  deadline: number;
  kind: keyof typeof CALLS;
  isOver?: boolean;
  /** What a vote's function read of the account, and the vote it stored. */
  sawUnder18?: boolean;
  readAt?: number;
  stored?: { billId: string; votedAt: string };
}
/** A call waiting for its turn: to the database, the queue or the geocoder. */
interface Waiting {
  /** When it goes through: some calls take a moment, and some crawl while others pass them. */
  readyAt: number;
  run: () => Promise<void>;
}

const running = new AsyncLocalStorage<Actor>();
let mockSend: (command: Command) => Promise<unknown>;
let mockQueueSend: (command: { input: { DelaySeconds: number; MessageBody: string } }) => Promise<unknown>;

jest.mock("@aws-sdk/client-dynamodb", () => ({
  ...jest.requireActual("@aws-sdk/client-dynamodb"),
  DynamoDBClient: jest.fn(() => ({ send: (command: never) => mockSend(command) })),
}));
jest.mock("@aws-sdk/client-sqs", () => ({
  ...jest.requireActual("@aws-sdk/client-sqs"),
  SQSClient: jest.fn(() => ({ send: (command: never) => mockQueueSend(command) })),
}));
jest.mock("@aws-sdk/client-secrets-manager", () => ({
  ...jest.requireActual("@aws-sdk/client-secrets-manager"),
  SecretsManagerClient: jest.fn(() => ({ send: async () => ({ SecretString: "salt" }) })),
}));

/** mulberry32: the same seed gives the same sequence, so a failure can be run again. */
const randomFrom = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
};

const settle = () => new Promise((resolve) => setImmediate(resolve));
const KEY = strings({ userId: USER });
const throttled = () => Object.assign(new Error("Throttled"), { name: "ThrottlingException" });

let functions: VoteFunctions & AccountFunctions;

/** Plays one random sequence until nothing is left to happen, and answers with what went wrong. */
async function play(seed: number): Promise<string[]> {
  const random = randomFrom(seed);
  const chance = (probability: number) => random() < probability;
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)];
  const problems: string[] = [];

  const db = new VotesDynamo(2);
  let now = Date.parse("2027-03-01T12:00:00.000Z");
  const advance = (ms: number) => {
    now += ms;
    jest.setSystemTime(now);
  };
  advance(0);

  const waiting: Waiting[] = [];
  /** What the person does a moment later, while something else is still under way. */
  const plans: Array<{ dueAt: number; act: () => unknown }> = [];
  const soon = (act: () => unknown, within: number) => plans.push({ dueAt: now + Math.floor(random() * within), act });
  /** The queue, with the request that sent each message; none, and no body, for one sent by hand. */
  const messages: Array<{ dueAt: number; body?: string; sender?: Actor }> = [];
  const votes: Array<{ actor: Actor; saysNotCounted: boolean }> = [];
  /** The answers as they were saved. */
  const answers: Array<{ savedAt: number; under18: boolean; sender: Actor }> = [];
  /** What the person's app holds: their answer, and the votes it could not send yet. */
  let appUnder18 = false;
  const unsent: Array<Record<string, unknown>> = [];

  const isMarked = (row: Item | undefined) => row?.adultEligible?.BOOL === false;
  const traces = (row: Item | undefined) => ADDRESS_TRACES.filter((name) => row?.[name]);
  const districtOf = (row: Item | undefined) => (row?.resolvedDistrict ?? row?.selfAttestedDistrict)?.S;
  const accountRow = () => db.get(TABLES.accounts, KEY);

  /** Makes `work` wait for its turn. It fails now and then, before it is carried out or, less often, after. */
  const waitForTurn = <T>(work: (actor: Actor) => Promise<T>, isRaced = false): Promise<T> =>
    new Promise((resolve, reject) => {
      const actor = running.getStore()!;
      const run = async () => {
        if (chance(CALLS[actor.kind].fails)) return reject(throttled());
        try {
          const answer = await work(actor);
          if (chance(0.01)) reject(throttled());
          else resolve(answer);
        } catch (error) {
          reject(error);
        }
      };
      const takes = Math.floor(random() * (isRaced ? REQUEST_LIMIT : pick(CALLS[actor.kind].takes)));
      waiting.push({ readyAt: Math.min(now + takes, Math.max(now, actor.deadline)), run });
    });

  mockSend = (command) => {
    const input = command.input ?? {};
    const { name } = command.constructor;
    // Only the job updates a vote.
    const isVoteWrite = input.TableName === TABLES.votes && name === "UpdateItemCommand";
    const isRaced = isVoteWrite && chance(0.1);
    if (isRaced) voteAsAdultMeanwhile(pick([input.Key!.billId.S!, pick(BILLS)]));
    return waitForTurn(async (actor) => {
      const wasMarked = isVoteWrite && isMarked(db.get(TABLES.votes, input.Key!));
      const before = accountRow();

      const answer = (await db.send(command)) as { Item?: Item };

      if (wasMarked && !isMarked(db.get(TABLES.votes, input.Key!))) problems.push("a mark was taken back");
      const after = accountRow();
      if (before?.adultStatus?.S === UNDER_18 && after?.adultStatus?.S === UNDER_18) {
        if (traces(after).length > traces(before).length) problems.push("an address was saved on an under-18 account");
      }
      if (before?.addressChangeLog && !after?.addressChangeLog && actor.kind !== "deletion") {
        problems.push("the dates of address changes were lost");
      }
      if (actor.kind === "job") {
        if (traces(after).length < traces(before).length && before?.adultStatus?.S !== UNDER_18) {
          problems.push("the job took the address off an account that is not under 18");
        }
        if (districtOf(after) !== districtOf(before)) problems.push("the job changed the district");
      }
      if (name === "GetItemCommand" && input.TableName === TABLES.accounts) {
        actor.sawUnder18 = answer.Item?.adultStatus?.S === UNDER_18;
        actor.readAt = now;
      }
      if (name === "PutItemCommand" && input.TableName === TABLES.votes) {
        actor.stored = { billId: input.Item!.billId.S!, votedAt: input.Item!.votedAt.S! };
      }
      if (actor.kind === "answer" && name === "UpdateItemCommand") {
        answers.push({ savedAt: now, under18: after?.adultStatus?.S === UNDER_18, sender: actor });
      }
      return answer;
    }, isRaced);
  };
  mockQueueSend = ({ input }) =>
    waitForTurn(
      async (sender) =>
        void messages.push({ dueAt: now + input.DelaySeconds * SECOND, body: input.MessageBody, sender }),
    );
  global.fetch = ((url: string) =>
    waitForTurn(async () => {
      const matchedAddress = new URL(url).searchParams.get("street")!;
      const geographies = { "119th Congressional Districts": [{ CD119FP: ADDRESSES[matchedAddress] }] };
      const addressMatches = [{ matchedAddress, addressComponents: { state: "IL" }, geographies }];
      return { ok: true, json: async () => ({ result: { addressMatches } }) };
    })) as never;

  const start = (kind: Actor["kind"], limit: number, work: () => Promise<unknown>): Actor => {
    const actor: Actor = { deadline: now + limit, kind };
    void running
      .run(actor, work)
      .catch((error: unknown) => {
        if ((error as Error).name !== "ThrottlingException") problems.push(String(error));
      })
      .finally(() => (actor.isOver = true));
    return actor;
  };

  // ── What the person does ──
  const sendVote = (body: Record<string, unknown>) => {
    const actor = start("vote", REQUEST_LIMIT, () => functions.vote(USER, body));
    votes.push({ actor, saysNotCounted: body.counted === false });
  };
  const tapVote = () => {
    const billId = pick(BILLS);
    // As app 1.4 does: a vote tapped in an under-18 account says so, and so do new reasons on a vote that is not counted.
    const onlyReasons = chance(0.3) && isMarked(db.get(TABLES.votes, strings({ userId: USER, billId })));
    const body = {
      billId,
      feedback: pick(["Yea", "Nay", "Abstain"]),
      ...(chance(0.5) ? { reasons: [pick(["education", "healthcare"])] } : {}),
      ...(appUnder18 || onlyReasons ? { counted: false } : {}),
    };
    if (chance(0.25)) unsent.push(body);
    else sendVote(body);
  };
  // Another phone, or an older app, that has not heard of the last answer: it never says a vote is not counted.
  const otherPhoneVotes = () => sendVote({ billId: pick(BILLS), feedback: pick(["Yea", "Nay"]) });
  const answerAge = () => {
    // With the group, as app 1.4 sends it, or without.
    const body = pick([
      ...Array(4).fill({ isAdult: false, ageGroup: "13_17" }),
      ...Array(4).fill({ isAdult: true, ageGroup: "18_plus" }),
      { isAdult: false },
      { isAdult: true },
    ]) as { isAdult: boolean; ageGroup?: string };
    appUnder18 = !body.isAdult;
    start("answer", REQUEST_LIMIT, () => functions.answerAge(USER, body));
  };
  /** Changes the answer to 18 or older and votes on the bill at once. */
  const voteAsAdultMeanwhile = (billId: string) => {
    appUnder18 = false;
    start("answer", REQUEST_LIMIT, async () => {
      await functions.answerAge(USER, { isAdult: true, ageGroup: "18_plus" });
      sendVote({ billId, feedback: pick(["Yea", "Nay"]) });
    });
  };
  const changeDistrict = () =>
    start("district", REQUEST_LIMIT, () =>
      chance(0.7)
        ? functions.verifyAddress(USER, pick(Object.keys(ADDRESSES)))
        : functions.pickDistrict(USER, pick(["12", "13"])),
    );
  const deleteAccount = () => start("deletion", DELETION_LIMIT, () => functions.deleteAccount(USER));

  // ── What the queue does ──
  const deliver = () => {
    const due = messages.filter((message) => message.dueAt <= now);
    if (due.length === 0) return;
    const [{ sender, body }] = messages.splice(messages.indexOf(pick(due)), 1);
    if (chance(0.3)) soon(pick([answerAge, changeDistrict, otherPhoneVotes]), 2 * SECOND);
    start("job", JOB_LIMIT, async () => {
      if (!(await functions.correct(USER, body))) return messages.push({ dueAt: now + RETRY_AFTER, body, sender });
      // At least once: now and then the queue delivers a message that was handled again, much later.
      if (chance(0.1)) messages.push({ dueAt: now + Math.floor(random() * 600) * SECOND, body, sender });
      // The message of the last answer is the last one that has to come: from here on no vote may be left that was
      // counted, or that was decided before the answer and is still being stored.
      const last = answers.at(-1);
      if (!last?.under18 || last.sender !== sender || accountRow()?.adultStatus?.S !== UNDER_18) return;
      if (!db.rows(TABLES.votes).every(isMarked)) problems.push("counted after the answer's message was handled");
      if (votes.some(({ actor }) => actor.sawUnder18 === false && !actor.isOver)) {
        problems.push("a vote decided before the answer outlasts the answer's message");
      }
    });
  };

  /** Lets time pass, at most to the moment the next thing is due. */
  const wait = (ms: number) => {
    const next = [...waiting.map(({ readyAt }) => readyAt), ...[...messages, ...plans].map(({ dueAt }) => dueAt)];
    const limit = Math.min(...next.filter((at) => at > now)) - now;
    advance(Math.max(1, Math.min(ms, limit)));
  };
  /** Makes one of the calls whose time has come. */
  const step = async (ready: Waiting[]) => {
    const next = pick(ready);
    waiting.splice(waiting.indexOf(next), 1);
    await next.run();
    await settle();
  };

  // The account as it is before this change: some without an answer, with old votes that have no mark, time or stamp.
  db.put(TABLES.accounts, { ...KEY, ...(chance(0.5) ? strings({ adultStatus: "attested_adult" }) : {}) });
  for (const billId of BILLS.filter(() => chance(0.4))) {
    db.put(TABLES.votes, strings({ userId: USER, billId, feedback: "Yea" }));
  }

  const actions = [
    ...Array<() => void>(6).fill(tapVote),
    ...Array<() => void>(4).fill(otherPhoneVotes),
    ...Array<() => void>(3).fill(
      () => unsent.length > 0 && sendVote(unsent.splice(unsent.indexOf(pick(unsent)), 1)[0]),
    ),
    ...Array<() => void>(4).fill(answerAge),
    // On two phones, while the answer is being saved.
    ...Array<() => void>(4).fill(() => [answerAge(), soon(otherPhoneVotes, REQUEST_LIMIT)]),
    ...Array<() => void>(2).fill(() => [changeDistrict(), soon(answerAge, REQUEST_LIMIT)]),
    ...Array<() => void>(3).fill(changeDistrict),
    () => chance(0.3) && deleteAccount(),
    () => messages.push({ dueAt: now + Math.floor(random() * 60) * SECOND }),
  ];
  let left = 6 + Math.floor(random() * 16);
  while (left > 0 || plans.length > 0 || waiting.length > 0 || messages.length > 0) {
    const ready = waiting.filter(({ readyAt }) => readyAt <= now);
    const planned = plans.findIndex(({ dueAt }) => dueAt <= now);
    if (left > 0 && chance(0.35)) {
      left -= 1;
      pick(actions)();
      await settle();
    } else if (planned >= 0) {
      plans.splice(planned, 1)[0].act();
      await settle();
    } else if (ready.length > 0) await step(ready);
    else if (messages.some((message) => message.dueAt <= now) && chance(0.5)) {
      deliver();
      await settle();
    } else wait(chance(0.8) ? Math.floor(random() * 3 * SECOND) : Math.floor(random() * 40 * SECOND));
    advance(1);
  }

  // ── What has to hold once nothing is left to happen ──
  const account = accountRow();
  if (account?.adultStatus?.S === UNDER_18) {
    problems.push(...traces(account).map((name) => `left on an under-18 account: ${name}`));
  } else if (account?.ageGroup) problems.push("a group beside another answer");
  if (account?.deletionStatus?.S === "completed") {
    const left = Object.keys(account).filter((name) => !/^(userId|deletion\w+|updatedAt)$/.test(name));
    problems.push(...left.map((name) => `left on a deleted account: ${name}`));
  }
  const places = db.rows(TABLES.claims);
  const held = places.filter(({ member }) => member.S === `USER#${USER}`).map(({ claimKey }) => claimKey.S);
  if (held.some((claimKey) => claimKey !== `U#${account?.verifiedAddressKey?.S}`))
    problems.push("a place nobody holds");
  const counted = (kind: string) =>
    places
      .filter(({ claimKey, member }) => member.S === "#COUNT" && claimKey.S!.startsWith(kind))
      .reduce((sum, { n }) => sum + Number(n.N), 0);
  if (counted("U#") !== held.length || counted("S#") !== held.length) problems.push("the counters are not the places");
  const lastUnder18 = Math.max(0, ...answers.filter(({ under18 }) => under18).map(({ savedAt }) => savedAt));
  for (const row of db.rows(TABLES.votes)) {
    const where = `${row.billId.S} at ${row.votedAt?.S ?? "no time"}`;
    if (account?.adultStatus?.S === UNDER_18 && !isMarked(row))
      problems.push(`counted in an under-18 account: ${where}`);
    const cast = votes.find(
      ({ actor }) => actor.stored?.billId === row.billId.S && actor.stored?.votedAt === row.votedAt?.S,
    );
    if (!cast) continue;
    const castUnder18 = cast.saysNotCounted || cast.actor.sawUnder18;
    if (castUnder18 && !isMarked(row)) problems.push(`counted, but cast under 18: ${where}`);
    if (!castUnder18 && cast.actor.readAt! > lastUnder18 && isMarked(row)) {
      problems.push(`not counted, but cast by an adult after the last under-18 answer: ${where}`);
    }
  }
  return problems;
}

let restoreEnv: () => void;
const consoleBefore = { ...console };

beforeAll(() => {
  // No bill list here: which bills exist is not what this test is about, and it would add three calls to every vote.
  // Address limits only watch, so one account can keep changing its address in a sequence.
  restoreEnv = applyTestEnv({
    ...VOTES_ENV,
    MANIFEST_TABLE_NAME: undefined,
    VERIFICATION_LIMITS_MODE: "watch",
  });
  functions = { ...loadVoteFunctions({ MANIFEST_TABLE_NAME: undefined }), ...loadAccountFunctions() };
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  // Not spies: they would keep every line of thousands of sequences.
  Object.assign(console, { log: () => {}, info: () => {}, warn: () => {}, error: () => {} });
});
afterAll(() => {
  Object.assign(console, consoleBefore);
  jest.useRealTimers();
  restoreEnv();
});

it(`holds after each of ${SEQUENCES} random sequences`, async () => {
  const failures: string[] = [];
  for (let seed = 1; seed <= SEQUENCES && failures.length < 10; seed += 1) {
    for (const problem of await play(seed)) failures.push(`seed ${seed}: ${problem}`);
  }
  expect(failures).toEqual([]);
}, 240_000);
