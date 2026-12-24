/**
 * Random orders (project decision, 2026-12-23). One account answers its age, votes, changes votes and reasons, changes
 * its answer and its district, sends votes late and deletes its data, in thousands of random sequences. The requests
 * overlap: every database call of every request waits until the test picks it, so an answer lands between a vote's read
 * of the account and its write, and a vote between two pages of the correcting job. While the job is marking votes, the
 * person often says they are 18 or older and votes again: the one race in which it could take out a vote that counts. The
 * queue delivers messages late, twice and out of order, and the job fails now and then. When everything has settled:
 *
 * - no vote of an account that is under 18 is counted;
 * - no vote cast while the account was under 18 is counted, whatever the answer became since;
 * - a vote the account cast as an adult after its last under-18 answer is counted, so the job never takes one out;
 * - nothing ever turned a vote that was not counted into one that is, except a new vote.
 *
 * SetFeedback and RestampUserVotes are the real functions. The other requests are written here as the database calls
 * they make. The age answer's own function sends no message yet, so `answer` below states what its message has to do:
 * leave before the answer is saved, and wait 30 s, because a vote decided before the answer can be saved up to 10 s
 * after it.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { applyTestEnv } from "./fixtures/env";
import type { Command, Item } from "./fixtures/resultsWorld";
import { loadVoteFunctions, strings, TABLES, VotesDynamo, VOTES_ENV, type VoteFunctions } from "./fixtures/votesWorld";

const SEQUENCES = 3_000;
const SECOND = 1_000;
/** The longest a request of the user API runs, and a job: their Lambda timeouts. */
const REQUEST_LIMIT = 10 * SECOND;
const JOB_LIMIT = 60 * SECOND;
/** The longest an account deletion runs. */
const DELETION_LIMIT = 28 * SECOND;
const AGE_MESSAGE_DELAY = 30 * SECOND;
const DISTRICT_MESSAGE_DELAY = 10 * SECOND;
/** How long a failed message stays hidden before the queue delivers it again. */
const RETRY_AFTER = 360 * SECOND;

const USER = "user-1";
const BILLS = ["b1", "b2", "b3", "b4", "b5"];
const UNDER_18 = "self_reported_under18";

/** One request or job under way, or done. */
interface Actor {
  /** It is over by then: its last calls are made at that moment at the latest. */
  deadline: number;
  isJob: boolean;
  /** What a vote's function read of the account, and the vote it stored. */
  sawUnder18?: boolean;
  readAt?: number;
  stored?: { billId: string; votedAt: string };
}
/** A database call waiting for its turn. */
interface Waiting {
  actor: Actor;
  /** How likely it is to be the next one made: some calls crawl while others pass them. */
  speed: number;
  run: () => Promise<void>;
}

const running = new AsyncLocalStorage<Actor>();
let mockSend: (command: Command) => Promise<unknown>;

jest.mock("@aws-sdk/client-dynamodb", () => ({
  ...jest.requireActual("@aws-sdk/client-dynamodb"),
  DynamoDBClient: jest.fn(() => ({ send: (command: never) => mockSend(command) })),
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
const call = (name: string, input: Record<string, unknown>) => mockSend({ constructor: { name }, input });
const KEY = strings({ userId: USER });

let functions: VoteFunctions;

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
  const messages: Array<{ dueAt: number }> = [];
  const votes: Array<{ actor: Actor; saysNotCounted: boolean }> = [];
  /** When each answer was saved. */
  const answers: Array<{ savedAt: number; under18: boolean }> = [];
  /** What the person's app holds: their answer, and the votes it could not send yet. */
  let appUnder18 = false;
  const unsent: Array<Record<string, unknown>> = [];

  const isMarked = (row: Item | undefined) => row?.adultEligible?.BOOL === false;
  mockSend = (command) =>
    new Promise((resolve, reject) => {
      const actor = running.getStore()!;
      const input = command.input ?? {};
      const isMarking =
        actor.isJob && input.TableName === TABLES.votes && command.constructor.name === "UpdateItemCommand";
      const isRaced = isMarking && chance(0.1);
      if (isRaced) voteAsAdultMeanwhile(pick([input.Key!.billId.S!, pick(BILLS)]));
      const run = async () => {
        if (actor.isJob && chance(0.04)) {
          reject(Object.assign(new Error("Throttled"), { name: "ThrottlingException" }));
          return;
        }
        const isVoteWrite = input.TableName === TABLES.votes && command.constructor.name === "UpdateItemCommand";
        const wasMarked = isVoteWrite && isMarked(db.get(TABLES.votes, input.Key!));
        try {
          const answer = (await db.send(command)) as { Item?: Item };
          if (wasMarked && !isMarked(db.get(TABLES.votes, input.Key!))) problems.push("a mark was taken back");
          if (command.constructor.name === "GetItemCommand" && input.TableName === TABLES.accounts) {
            actor.sawUnder18 = answer.Item?.adultStatus?.S === UNDER_18;
            actor.readAt = now;
          }
          if (command.constructor.name === "PutItemCommand" && input.TableName === TABLES.votes) {
            actor.stored = { billId: input.Item!.billId.S!, votedAt: input.Item!.votedAt.S! };
          }
          resolve(answer);
        } catch (error) {
          reject(error);
        }
      };
      waiting.push({ actor, speed: isRaced ? 0.02 : pick([0.02, 0.3, 1]), run });
    });

  const start = (limit: number, work: () => Promise<unknown>, isJob = false): Actor => {
    const actor: Actor = { deadline: now + limit, isJob };
    void running.run(actor, work).catch((error: unknown) => {
      if ((error as Error).name !== "ConditionalCheckFailedException") problems.push(String(error));
    });
    return actor;
  };

  // ── What the person does ──
  const sendVote = (body: Record<string, unknown>) => {
    const actor = start(REQUEST_LIMIT, () => functions.vote(USER, body));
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
  const answer = (under18: boolean, andThen = () => {}) => {
    appUnder18 = under18;
    start(REQUEST_LIMIT, async () => {
      const { Item: account } = (await call("GetItemCommand", { TableName: TABLES.accounts, Key: KEY })) as {
        Item?: Item;
      };
      if (["in_progress", "completed"].includes(account?.deletionStatus?.S ?? "")) return;
      if (under18) messages.push({ dueAt: now + AGE_MESSAGE_DELAY });
      await call("UpdateItemCommand", {
        TableName: TABLES.accounts,
        Key: KEY,
        UpdateExpression: "SET adultStatus = :answer",
        ConditionExpression: `${account?.adultStatus ? "adultStatus = :read" : "attribute_not_exists(adultStatus)"} AND NOT deletionStatus = :completed`,
        ExpressionAttributeValues: {
          ...strings({ ":answer": under18 ? UNDER_18 : "attested_adult", ":completed": "completed" }),
          ...(account?.adultStatus ? { ":read": account.adultStatus } : {}),
        },
      });
      answers.push({ savedAt: now, under18 });
      andThen();
    });
  };
  /** Changes the answer to 18 or older and votes on the bill at once. */
  const voteAsAdultMeanwhile = (billId: string) =>
    answer(false, () => sendVote({ billId, feedback: pick(["Yea", "Nay"]) }));
  const changeDistrict = () => {
    const verified = chance(0.6);
    start(REQUEST_LIMIT, async () => {
      messages.push({ dueAt: now + DISTRICT_MESSAGE_DELAY });
      await call("UpdateItemCommand", {
        TableName: TABLES.accounts,
        Key: KEY,
        UpdateExpression:
          "SET constituentVerified = :verified, verificationStatus = :status, resolvedState = :state, resolvedDistrict = :district",
        ConditionExpression: "NOT deletionStatus = :completed",
        ExpressionAttributeValues: {
          ":verified": { BOOL: verified },
          ...strings({ ":status": verified ? "likely_constituent" : "self_attested", ":completed": "completed" }),
          ...strings({ ":state": "CA", ":district": pick(["CA-12", "CA-13"]) }),
        },
      });
    });
  };
  const deleteAccount = () => {
    const fails = chance(0.6);
    const setStatus = (status: string) =>
      call("UpdateItemCommand", {
        TableName: TABLES.accounts,
        Key: KEY,
        UpdateExpression: "SET deletionStatus = :status",
        ExpressionAttributeValues: strings({ ":status": status }),
      });
    if (["in_progress", "completed"].includes(db.get(TABLES.accounts, KEY)?.deletionStatus?.S ?? "")) return;
    start(DELETION_LIMIT, async () => {
      await setStatus("in_progress");
      for (const billId of BILLS) {
        // A deletion that fails leaves the votes it had not reached.
        if (fails && chance(0.3)) return setStatus("failed");
        await call("DeleteItemCommand", { TableName: TABLES.votes, Key: strings({ userId: USER, billId }) });
      }
      if (fails) return setStatus("failed");
      // The tombstone replaces the account's row and holds no answer.
      await call("PutItemCommand", {
        TableName: TABLES.accounts,
        Item: strings({ userId: USER, deletionStatus: "completed" }),
      });
    });
  };

  // ── What the queue does ──
  const deliver = () => {
    const due = messages.filter((message) => message.dueAt <= now);
    if (due.length === 0) return;
    messages.splice(messages.indexOf(pick(due)), 1);
    start(
      JOB_LIMIT,
      async () => {
        if (!(await functions.correct(USER))) messages.push({ dueAt: now + RETRY_AFTER });
        // At least once: now and then the queue delivers a message that was handled again, much later.
        else if (chance(0.1)) messages.push({ dueAt: now + Math.floor(random() * 600) * SECOND });
      },
      true,
    );
  };

  /** Lets time pass, at most to the moment the first request under way has to be over. */
  const wait = (ms: number) => {
    const limit = Math.min(...waiting.map(({ actor }) => actor.deadline)) - now;
    advance(Math.max(1, Math.min(ms, limit)));
  };
  /** Makes one waiting call: of a request whose time is up, else of any, by their speeds. */
  const step = async () => {
    const late = waiting.filter(({ actor }) => actor.deadline <= now + waiting.length);
    const candidates = late.length > 0 ? late : waiting;
    let turn = random() * candidates.reduce((sum, { speed }) => sum + speed, 0);
    const next = candidates.find(({ speed }) => (turn -= speed) < 0) ?? candidates[0];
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
    ...Array<() => void>(4).fill(() => answer(chance(0.6))),
    changeDistrict,
    () => chance(0.5) && deleteAccount(),
    () => messages.push({ dueAt: now + Math.floor(random() * 60) * SECOND }),
  ];
  let left = 6 + Math.floor(random() * 16);
  while (left > 0 || waiting.length > 0 || messages.length > 0) {
    if (left > 0 && chance(0.35)) {
      left -= 1;
      pick(actions)();
      await settle();
    } else if (waiting.length > 0 && chance(0.6)) await step();
    else if (messages.some((message) => message.dueAt <= now) && chance(0.5)) {
      deliver();
      await settle();
    } else wait(chance(0.8) ? Math.floor(random() * 3 * SECOND) : Math.floor(random() * 40 * SECOND));
    advance(1);
  }

  // ── What has to hold once nothing is left to happen ──
  const account = db.get(TABLES.accounts, KEY);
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
  restoreEnv = applyTestEnv({ ...VOTES_ENV, MANIFEST_TABLE_NAME: undefined });
  functions = loadVoteFunctions({ MANIFEST_TABLE_NAME: undefined });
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
}, 120_000);
