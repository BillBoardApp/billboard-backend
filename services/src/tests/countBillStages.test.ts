import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { bucketSource, countBill, folderSource, parseArgs, runCountBillStages } from "../../scripts/countBillStages";

/*
 * count:bill-stages (STAGE-VIEW): counts stored bills per stage and group, and lists the bills a person should look at
 * before the replay. It reads only: ListObjectsV2 and GetObject, or files in a folder.
 */

type Action = { actionCode?: string; actionDate: string; text: string; type?: string };

const INTRODUCED: Action = { actionCode: "Intro-H", actionDate: "2025-02-10", text: "Introduced in House" };
const HOUSE: Action = { actionCode: "8000", actionDate: "2025-03-10", text: "Passed/agreed to in House." };
const CHANGED: Action = {
  actionCode: "17000",
  actionDate: "2025-04-02",
  text: "Passed/agreed to in Senate: Passed Senate with an amendment by Voice Vote.",
};
const bill = (billStatus: string | undefined, ...actions: Action[]) =>
  JSON.stringify({ kind: "processed", ...(billStatus ? { billStatus } : {}), actions: [...actions, INTRODUCED] });

const BILLS: Record<string, string> = {
  "BILLS-119hr1.json": bill("New"),
  "BILLS-119hr2.json": bill("Passed", HOUSE),
  "BILLS-119hr3.json": bill("Passed", CHANGED, HOUSE),
  "BILLS-119hr4.json": bill("New", {
    actionCode: "5000",
    actionDate: "2025-03-01",
    text: "Reported by the Committee on Ways and Means. H. Rept. 119-7.",
  }),
  "BILLS-119hr5.json": bill(
    "New",
    { actionCode: "99999", actionDate: "2025-03-02", text: "Reported by the Committee on Rules." },
    { actionCode: "H19000", actionDate: "2025-03-01", text: "Ordered to be Reported by Voice Vote." },
  ),
  "BILLS-120s6.json": bill("New", {
    actionCode: "H19000",
    actionDate: "2027-03-01",
    text: "Ordered to be Reported by",
  }),
};

const sourceOf = (bills: Record<string, string>) => ({
  describe: "test bills",
  names: async () => Object.keys(bills),
  read: async (name: string) => bills[name],
});

const run = async (bills: Record<string, string>, list: Parameters<typeof runCountBillStages>[1]["list"] = []) => {
  const lines: string[] = [];
  const result = await runCountBillStages(sourceOf(bills), { list, concurrency: 2 }, (line) =>
    lines.push(String(line)),
  );
  return { ...result, lines, text: lines.join("\n") };
};

describe("count:bill-stages", () => {
  it("counts each Congress by stage, by group while it sits, and by group once it has ended", async () => {
    const { exitCode, summary, text } = await run(BILLS);

    expect(exitCode).toBe(0);
    expect(summary).toEqual({
      bills: 6,
      differ: 1,
      reported: 1,
      uncoded: 1,
      putAside: 0,
      presentedEarly: 0,
      undated: 0,
      unreadable: 0,
    });
    const [first, second] = text.split("Congress 120:");
    expect(first).toContain("Congress 119: 5 bills");
    expect(first).toMatch(/\n {2}committee +2\n/);
    expect(first).toMatch(/\n {2}passed_both_differ +1\n/);
    expect(first).toMatch(/\n {2}law +0\n/);
    expect(first).toContain(
      "While it sits: In committee 3 | Waiting for a vote 1 | Passed one chamber 1 | Approved 0 | Rejected 0",
    );
    expect(first).toContain(
      "Once it has ended: Ended without passing 4 | Passed one chamber only 1 | Approved 0 | Rejected 0",
    );
    expect(second).toContain(" 1 bills");
  });

  it("lists every bill passed in two forms and every reported one, and reports in words without a known code", async () => {
    const { lines, text } = await run(BILLS);

    expect(text).toContain(
      "passed_both_differ: 1\n  BILLS-119hr3 Passed: passed_both_differ on 2025-04-02; last floor",
    );
    expect(text).toContain("reported: 1\n  BILLS-119hr4 New: reported on 2025-03-01; last floor step none; latest");
    expect(text).toContain(
      "without a code the rule reads: 1\n  BILLS-119hr5 committee: Reported by the Committee on Rules.",
    );
    expect(lines.at(-1)).toBe(
      "Bill stages: bills=6 differ=1 reported=1 uncoded=1 putAside=0 presentedEarly=0 undated=0 unreadable=0",
    );
    // Another stage's bills only when asked for.
    expect(text).not.toContain("BILLS-119hr2 ");
    expect((await run(BILLS, ["passed_house"])).text).toContain("passed_house: 1\n  BILLS-119hr2 Passed: passed_house");
  });

  it("lists bills in committee that were put aside, and bills presented without a passage by both chambers", async () => {
    const postponed = {
      actionDate: "2025-05-20",
      text: "Indefinitely postponed by Senate by Unanimous Consent.",
      type: "Floor",
    };
    const presented = { actionCode: "28000", actionDate: "2025-06-01", text: "Presented to President." };
    const senate = { ...CHANGED, text: "Passed/agreed to in Senate: Passed Senate without amendment by Voice Vote." };
    const { summary, text } = await run({
      "BILLS-119sjres1.json": bill("New", postponed),
      // Put aside after its chamber passed it: the stage says how far it got, so nobody has to look.
      "BILLS-119hr2.json": bill("Passed", postponed, HOUSE),
      "BILLS-119hr3.json": bill("New", presented),
      "BILLS-119hr4.json": bill("Passed", presented, HOUSE),
      "BILLS-119hr5.json": bill("Passed", presented, senate, HOUSE),
    });

    expect(summary).toMatchObject({ bills: 5, putAside: 1, presentedEarly: 2 });
    expect(text).toContain(
      "Put aside by its chamber, and counted as in committee: 1\n  BILLS-119sjres1 New: committee",
    );
    expect(text).toMatch(
      /Presented to the President, without a passage by both chambers: 2\n {2}BILLS-119hr3 New: .*\n {2}BILLS-119hr4 Passed: /,
    );
  });

  it("goes on past a bill it cannot read, counts it and fails", async () => {
    const { exitCode, summary, text } = await run({ ...BILLS, "BILLS-119hr7.json": "{not json", "BILLS-x.json": "{}" });

    expect(exitCode).toBe(1);
    expect(summary).toMatchObject({ bills: 6, unreadable: 2 });
    expect(text).toContain("unreadable BILLS-119hr7.json: ");
    expect(text).toContain("unreadable BILLS-x.json: not a bill guid");
  });

  it("reads a document wrapped in content.rawSnapshot as CreateBillsManifest does", () => {
    const snapshot = JSON.parse(bill("Failed", HOUSE));
    const wrapped = JSON.stringify({ kind: "processed", actions: [], content: { rawSnapshot: snapshot } });
    expect(countBill("BILLS-119hr2ih.json", wrapped)).toMatchObject({
      guid: "BILLS-119hr2",
      congress: "119",
      status: "Failed",
      stage: "failed",
    });
    expect(countBill("BILLS-119hr2.json", bill(undefined, HOUSE))).toMatchObject({
      status: "(none)",
      stage: "passed_house",
      latest: "2025-03-10 Passed/agreed to in House.",
    });
  });

  it("reads saved bills from a folder, and nothing else in it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bill-stages-"));
    try {
      writeFileSync(join(dir, "BILLS-119hr1.json"), BILLS["BILLS-119hr1.json"]);
      writeFileSync(join(dir, "notes.json"), "{}");
      const source = folderSource(dir);
      expect(await source.names()).toEqual(["BILLS-119hr1.json"]);
      expect(await source.read("BILLS-119hr1.json")).toBe(BILLS["BILLS-119hr1.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists the whole bucket prefix page by page and sends S3 nothing but reads", async () => {
    const sent: string[] = [];
    const s3 = {
      send: async (command: ListObjectsV2Command | GetObjectCommand) => {
        sent.push(command.constructor.name);
        const input = command.input as { Key?: string; ContinuationToken?: string };
        if (input.Key) return { Body: { transformToString: async () => BILLS[input.Key!.slice("processed/".length)] } };
        return input.ContinuationToken
          ? { Contents: [{ Key: "processed/BILLS-119hr2.json" }, { Key: "processed/old/BILLS-119hr9.json" }] }
          : { Contents: [{ Key: "processed/BILLS-119hr1.json" }, {}], IsTruncated: true, NextContinuationToken: "2" };
      },
    } as unknown as Pick<S3Client, "send">;
    const source = bucketSource(s3, "bucket", "processed/");

    const { summary } = await runCountBillStages(source, { list: [], concurrency: 1 }, () => undefined);

    expect(source.describe).toBe("s3://bucket/processed/");
    expect(summary).toMatchObject({ bills: 2, unreadable: 0 });
    expect(sent).toEqual(["ListObjectsV2Command", "ListObjectsV2Command", "GetObjectCommand", "GetObjectCommand"]);
  });

  it("reads its arguments, and refuses what it does not know", () => {
    expect(parseArgs([])).toEqual({ help: false, dir: null, list: [], concurrency: 16 });
    expect(parseArgs(["--dir", "saved", "--list", "law", "--list", "failed", "--concurrency", "4"])).toEqual({
      help: false,
      dir: "saved",
      list: ["law", "failed"],
      concurrency: 4,
    });
    expect(parseArgs(["-h"]).help).toBe(true);
    for (const bad of [["--dir"], ["--dir", "--list"], ["--list", "Law"], ["--concurrency", "0"], ["--write"]]) {
      expect(() => parseArgs(bad)).toThrow();
    }
  });
});
