process.env.TABLE_NAME = "test-table"; // set env vars before imports
import type { APIGatewayProxyEvent } from "aws-lambda";
import type { FederalSpendingV1 } from "../contracts";
import { handler } from "../handlers/fetchCongressMembersManifest";
import {
  buildFederalSpending,
  FEDERAL_SPENDING_RESOURCE,
  type SetByFigures,
  setByOf,
} from "../handlers/fetchCongressMembersManifest/federalSpending";
import { FEDERAL_SPENDING_2026 as FILE } from "../handlers/fetchCongressMembersManifest/federalSpending2026";

jest.mock("@aws-sdk/client-dynamodb", () => {
  const mockSend = jest.fn();
  return {
    DynamoDBClient: jest.fn(() => ({ send: mockSend })),
    __mockSend: mockSend,
    ScanCommand: jest.fn().mockImplementation((input) => ({ __type: "ScanCommand", input })),
    QueryCommand: jest.fn().mockImplementation((input) => ({ __type: "QueryCommand", input })),
    BatchGetItemCommand: jest.fn().mockImplementation((input) => ({ __type: "BatchGetItemCommand", input })),
  };
});

const { __mockSend: mockSend } = jest.requireMock("@aws-sdk/client-dynamodb");

/** A published decimal as a whole number of its last place, without floating point: "-1.50" at 2 places is -150n. */
const exact = (published: string, places: number): bigint => {
  const match = /^(-?)(\d+)\.(\d+)$/.exec(published);
  if (!match || match[3].length !== places) throw new Error(`${published} does not have ${places} decimal places`);
  return BigInt(`${match[1]}${match[2]}${match[3]}`);
};
const sum = (values: bigint[]): bigint => values.reduce((total, value) => total + value, 0n);
const CALENDAR_DAY = /^2026-12-\d{2}$/;

describe("the reviewed file for fiscal year 2026 (SPEND-1)", () => {
  test("Treasury's 19 areas add up to its total to the cent", () => {
    expect(FILE.areas).toHaveLength(19);
    expect(sum(FILE.areas.map((area) => exact(area.dollars, 2)))).toBe(exact(FILE.totalDollars, 2));
  });

  test("the Congressional Budget Office's three shares add up to its own total, for its own year", () => {
    const { billions, fiscalYear, source } = FILE.whoDecides;
    expect(sum([billions.yearlyBills, billions.lastingLaws, billions.interest].map((value) => exact(value, 3)))).toBe(
      exact(billions.total, 3),
    );
    expect(fiscalYear).toBe(2025);
    expect(source.publisher).not.toBe(FILE.source.publisher);
  });

  test("both figures for what sets each area's money add up to their publisher's own total, for their own year", () => {
    const { areas, fiscalYear } = FILE.areasSetBy;
    expect(fiscalYear).toBe(2025);
    expect(areas.map((figures) => figures.area)).toEqual(FILE.areas.map((area) => area.id));
    // Treasury's total outlays, September 2025.
    expect(sum(areas.map((figures) => exact(figures.totalDollars, 2)))).toBe(exact("7009973667049.30", 2));
    // Table 8.7's "Total outlays for discretionary programs". It has no line for the two areas without a figure.
    expect(sum(areas.map((figures) => BigInt(figures.yearlyMillions ?? "0")))).toBe(1_875_093n);
    expect(areas.filter((figures) => figures.yearlyMillions === null).map((figures) => figures.area)).toEqual([
      "netInterest",
      "offsettingReceipts",
    ]);
  });

  test("every number and every law names its https source and the day it was read", () => {
    const { areasSetBy } = FILE;
    const sources = [
      FILE.source,
      FILE.whoDecides.source,
      areasSetBy.source,
      areasSetBy.table,
      areasSetBy.totals,
      FILE.accountTable,
      ...FILE.laws.map((law) => law.text),
    ];
    for (const { url, readOn } of [...sources, ...FILE.bills.map((bill) => bill.page)]) {
      expect(url).toMatch(
        /^https:\/\/([a-z]+\.)*(treasury|whitehouse|house|govinfo|senate|cbo)\.gov\/|^https:\/\/github\.com\/US-CBO\//,
      );
      expect(readOn).toMatch(CALENDAR_DAY);
    }
  });

  test("holds all twelve yearly spending bills, each inside one of the year's laws", () => {
    expect(FILE.bills).toHaveLength(12);
    expect(new Set(FILE.bills.map((bill) => bill.id)).size).toBe(12);
    const laws = FILE.laws.map((law) => law.billGuid);
    expect(new Set(FILE.bills.map((bill) => bill.law))).toEqual(new Set(laws));
  });

  test("a checked link shows at least $1 billion for the area, for fiscal 2026, in the law and in the account table", () => {
    const checked = FILE.links.filter((link) => link.status === "checked");
    expect(checked.length).toBeGreaterThan(0);
    for (const link of checked) {
      expect(link.lawDollars).toBeGreaterThanOrEqual(1_000_000_000);
      // Below zero is money the account takes in.
      expect(Math.abs(link.cboMillions)).toBeGreaterThanOrEqual(1_000);
    }
  });

  test("a link left out as too small is under $1 billion in the law, in the account table, or in both", () => {
    const small = FILE.links.filter((link) => link.status === "tooSmall");
    expect(small.length).toBeGreaterThan(0);
    for (const { lawDollars, cboMillions } of small) {
      expect(lawDollars).not.toBeNull();
      expect(Math.min(lawDollars!, Math.abs(cboMillions) * 1_000_000)).toBeLessThan(1_000_000_000);
    }
  });

  test("counts only what a law opens in fiscal 2026, not what it opens on October 1, 2026", () => {
    const lawDollarsOf = (account: string) => FILE.links.find((link) => link.account === account)?.lawDollars;
    // $66,993,000 and $264,702,000; the law's $4,789,731,000 opens a year later.
    expect(lawDollarsOf("Indian health services")).toBe(331_695_000);
    // $15,490,264,000 less the $9,283,383,000 that opens a year later.
    expect(lawDollarsOf("Special education")).toBe(6_206_881_000);
  });

  test("lists each pair of area and bill once, and only areas and bills it has", () => {
    const pairs = FILE.links.map((link) => `${link.area} ${link.bill}`);
    expect(new Set(pairs).size).toBe(pairs.length);
    const areas = new Set<string>(FILE.areas.map((area) => area.id));
    const bills = new Set<string>(FILE.bills.map((bill) => bill.id));
    for (const link of FILE.links) {
      expect(areas.has(link.area)).toBe(true);
      expect(bills.has(link.bill)).toBe(true);
    }
  });
});

describe("GET /federal-spending", () => {
  const answer = (): FederalSpendingV1 => buildFederalSpending(FILE);

  test("the areas add up to the total exactly, largest first", () => {
    const { areas, totalCents } = answer();
    expect(totalCents).toBe(739_579_998_331_323);
    expect(areas.reduce((total, area) => total + area.amountCents, 0)).toBe(totalCents);
    expect(areas.map((area) => area.amountCents)).toEqual(
      areas.map((area) => area.amountCents).sort((left, right) => right - left),
    );
    expect(areas.every((area) => Number.isSafeInteger(area.amountCents))).toBe(true);
    expect(areas[0]).toMatchObject({ id: "socialSecurity", amountCents: 166_709_726_519_446 });
    // More came in than went out.
    expect(areas.filter((area) => area.amountCents < 0).map((area) => area.id)).toEqual([
      "commerceAndHousing",
      "offsettingReceipts",
    ]);
  });

  test("who decides keeps its own year, total and source", () => {
    expect(answer().whoDecides).toEqual({
      fiscalYear: 2025,
      totalCents: 700_998_600_000_000,
      yearlyBillsCents: 187_242_500_000_000,
      lastingLawsCents: 416_762_300_000_000,
      interestCents: 96_993_800_000_000,
      source: expect.objectContaining({ publisher: "Congressional Budget Office" }),
    });
    expect(answer().source.publisher).toBe("U.S. Treasury");
  });

  const setByArea = (spending: FederalSpendingV1) =>
    Object.fromEntries(spending.areas.map((area) => [area.id, area.setBy]));

  test("every area's setBy is what its two figures in the file give", () => {
    const recomputed = FILE.areasSetBy.areas.map(({ area, yearlyMillions, totalDollars }) => {
      const total = exact(totalDollars, 2);
      if (yearlyMillions === null || total <= 0n) return [area, undefined];
      const yearly = BigInt(yearlyMillions) * 100_000_000n;
      if (yearly * 100n >= total * 60n) return [area, "yearlyBills"];
      return [area, yearly * 100n <= total * 40n ? "lastingLaws" : "both"];
    });
    expect(setByArea(answer())).toStrictEqual(Object.fromEntries(recomputed));
  });

  // Pinned, so that a changed figure in the file cannot change what people read unnoticed.
  test("says what set most of each area's money in fiscal 2025", () => {
    expect(setByArea(answer())).toStrictEqual({
      socialSecurity: "lastingLaws",
      medicare: "lastingLaws",
      netInterest: undefined,
      health: "lastingLaws",
      nationalDefense: "yearlyBills",
      incomeSecurity: "lastingLaws",
      veterans: "lastingLaws",
      transportation: "yearlyBills",
      justice: "yearlyBills",
      education: "yearlyBills",
      communityDevelopment: "yearlyBills",
      naturalResources: "yearlyBills",
      agriculture: "both",
      internationalAffairs: "yearlyBills",
      science: "yearlyBills",
      generalGovernment: "both",
      energy: "both",
      commerceAndHousing: undefined,
      offsettingReceipts: undefined,
    });
  });

  test("60% or more is yearlyBills and 40% or less is lastingLaws, to the cent", () => {
    const setBy = (yearlyMillions: string, totalDollars: string) =>
      setByOf({ area: "energy", yearlyMillions, totalDollars });
    expect(setBy("60", "100000000.00")).toBe("yearlyBills");
    expect(setBy("60", "100000000.01")).toBe("both");
    expect(setBy("40", "99999999.99")).toBe("both");
    expect(setBy("40", "100000000.00")).toBe("lastingLaws");
    // Lasting laws took in more than they paid out, or yearly bills did.
    expect(setBy("180", "100000000.00")).toBe("yearlyBills");
    expect(setBy("-5", "100000000.00")).toBe("lastingLaws");
  });

  test.each<[string, SetByFigures]>([
    ["interest on the debt", { area: "netInterest", yearlyMillions: "0", totalDollars: "100000000.00" }],
    ["money that comes back", { area: "offsettingReceipts", yearlyMillions: "0", totalDollars: "100000000.00" }],
    ["an area whose total is zero", { area: "energy", yearlyMillions: "60", totalDollars: "0.00" }],
    ["an area whose total is below zero", { area: "energy", yearlyMillions: "60", totalDollars: "-100000000.00" }],
    ["an area without a yearly figure", { area: "energy", yearlyMillions: null, totalDollars: "100000000.00" }],
  ])("does not say what sets %s", (_reason, figures) => {
    expect(setByOf(figures)).toBeUndefined();
  });

  test("areasSetBy gives the year and the source, and is there only when an area has setBy", () => {
    expect(answer().areasSetBy).toStrictEqual({
      fiscalYear: 2025,
      source: {
        publisher: "Office of Management and Budget",
        title: "Historical Tables, Table 8.7",
        url: "https://www.whitehouse.gov/omb/information-resources/budget/historical-tables/",
        readOn: "2026-12-27",
      },
    });
    const withFigures = (areas: SetByFigures[]) =>
      buildFederalSpending({ ...FILE, areasSetBy: { ...FILE.areasSetBy, areas } });
    const oneArea = withFigures(FILE.areasSetBy.areas.filter((figures) => figures.area === "energy"));
    expect(oneArea.areasSetBy).toBeDefined();
    expect(oneArea.areas.filter((area) => "setBy" in area).map((area) => area.id)).toEqual(["energy"]);
    const none = withFigures(FILE.areasSetBy.areas.filter((figures) => figures.area === "commerceAndHousing"));
    expect(none).not.toHaveProperty("areasSetBy");
    expect(none.areas.some((area) => "setBy" in area)).toBe(false);
  });

  test("names, for each area, only the laws that were checked", () => {
    const lawsByArea = Object.fromEntries(
      answer().areas.map((area) => [area.id, area.laws.map((law) => law.billGuid.replace("BILLS-119", ""))]),
    );
    expect(lawsByArea).toEqual({
      socialSecurity: ["hr7148"],
      medicare: ["hr7148"],
      netInterest: [],
      health: ["hr5371", "hr7148"],
      nationalDefense: ["hr5371", "hr6938", "hr7148", "hr7147"],
      incomeSecurity: ["hr5371", "hr7148"],
      veterans: ["hr5371"],
      transportation: ["hr7148", "hr7147"],
      justice: ["hr6938", "hr7148", "hr7147"],
      education: ["hr6938", "hr7148"],
      communityDevelopment: ["hr6938", "hr7148", "hr7147"],
      naturalResources: ["hr6938"],
      agriculture: ["hr5371"],
      internationalAffairs: ["hr5371", "hr7148"],
      science: ["hr6938"],
      generalGovernment: ["hr5371", "hr7148"],
      energy: ["hr6938"],
      commerceAndHousing: ["hr6938", "hr7148"],
      offsettingReceipts: [],
    });
    const science = answer().areas.find((area) => area.id === "science");
    expect(science?.laws).toEqual([
      { billGuid: "BILLS-119hr6938", parts: ["Commerce, Justice, Science", "Energy and Water Development"] },
    ]);
  });

  test("leaves out a link that was not confirmed, and a law no area names any more", () => {
    const answered = buildFederalSpending({
      ...FILE,
      links: FILE.links.map((link) =>
        link.bill === "homelandSecurity" ? { ...link, status: "notConfirmed" as const } : link,
      ),
    });
    expect(JSON.stringify(answered)).not.toContain("hr7147");
    expect(answered.laws.map((law) => law.publicLaw)).toEqual(["119-37", "119-74", "119-75"]);
  });

  test("lists the four laws in the order they were signed, without the file's working notes", () => {
    expect(answer().laws).toEqual([
      expect.objectContaining({ billGuid: "BILLS-119hr5371", publicLaw: "119-37", becameLawOn: "2025-11-12" }),
      expect.objectContaining({ billGuid: "BILLS-119hr6938", publicLaw: "119-74", becameLawOn: "2026-01-23" }),
      expect.objectContaining({ billGuid: "BILLS-119hr7148", publicLaw: "119-75", becameLawOn: "2026-02-03" }),
      expect.objectContaining({ billGuid: "BILLS-119hr7147", publicLaw: "119-86", becameLawOn: "2026-04-30" }),
    ]);
    for (const law of answer().laws) {
      expect(Object.keys(law).sort()).toEqual(["becameLawOn", "billGuid", "publicLaw", "title"]);
    }
    expect(JSON.stringify(answer())).not.toMatch(/checked|tooSmall|cboMillions|account|yearlyMillions|totalDollars/);
  });

  test("is answered by its API resource, without a read of any table", async () => {
    mockSend.mockReset();
    const response = await handler({ resource: FEDERAL_SPENDING_RESOURCE } as APIGatewayProxyEvent);
    expect(FEDERAL_SPENDING_RESOURCE).toBe("/federal-spending");
    expect(response.statusCode).toBe(200);
    expect(response.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(response.body)).toEqual(answer());
    expect(mockSend).not.toHaveBeenCalled();
  });

  test("leaves GET /congress-members-manifest as it was", async () => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({ Items: [] });
    const response = await handler({ resource: "/congress-members-manifest" } as APIGatewayProxyEvent);
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual(expect.objectContaining({ count: 0, members: [] }));
    expect(mockSend).toHaveBeenCalled();
  });
});
