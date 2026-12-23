import type { APIGatewayProxyResult } from "aws-lambda";
import type { FederalSpendingSourceV1, FederalSpendingV1 } from "../../contracts";
import { FEDERAL_SPENDING_2026 } from "./federalSpending2026";

/**
 * SPEND-1, "Where federal money goes": GET /federal-spending. The figures of one finished fiscal year ship with the code
 * as one reviewed file (federalSpending2026.ts), so phones never call Treasury and the route reads no table. It is
 * public data, the same for everyone. FetchCongressMembersManifest answers it because the app's Congress tab already
 * calls that function, and UserAPIServiceStack has no room for a function of its own.
 */
export const FEDERAL_SPENDING_RESOURCE = "/federal-spending";

type AreaId =
  | "socialSecurity"
  | "medicare"
  | "netInterest"
  | "health"
  | "nationalDefense"
  | "incomeSecurity"
  | "veterans"
  | "transportation"
  | "justice"
  | "education"
  | "communityDevelopment"
  | "naturalResources"
  | "agriculture"
  | "internationalAffairs"
  | "science"
  | "generalGovernment"
  | "energy"
  | "commerceAndHousing"
  | "offsettingReceipts";

/** The twelve yearly spending bills. */
type BillId =
  | "agriculture"
  | "legislativeBranch"
  | "militaryConstructionVeterans"
  | "commerceJusticeScience"
  | "energyWater"
  | "interiorEnvironment"
  | "defense"
  | "laborHealthEducation"
  | "transportationHousing"
  | "financialServices"
  | "stateDepartment"
  | "homelandSecurity";

/** A page the file was checked against, and the day it was read. */
type ReadPage = Pick<FederalSpendingSourceV1, "url" | "readOn">;

/** One yearly bill's money in one area, with the account that shows it. Only `checked` links are served. */
export interface SpendingLink {
  area: AreaId;
  bill: BillId;
  account: string;
  /** The account's dollars in the law that can be used in the file's fiscal year; null when it could not be read. */
  lawDollars: number | null;
  /** The account's budget authority in this area in the account table, in millions. Below zero: money it takes in. */
  cboMillions: number;
  status: "checked" | "tooSmall" | "notConfirmed";
}

/** A reviewed year. Amounts are text, exactly as their source publishes them. */
export interface FederalSpendingFile {
  fiscalYear: number;
  source: FederalSpendingSourceV1;
  totalDollars: string;
  areas: Array<{ id: AreaId; name: string; sourceName: string; dollars: string }>;
  whoDecides: {
    fiscalYear: number;
    source: FederalSpendingSourceV1;
    billions: { total: string; yearlyBills: string; lastingLaws: string; interest: string };
  };
  laws: Array<FederalSpendingV1["laws"][number] & { text: ReadPage }>;
  bills: Array<{ id: BillId; name: string; law: string; page: ReadPage }>;
  accountTable: ReadPage;
  links: SpendingLink[];
}

const CENT_PLACES_PER_DOLLAR = 2;
const CENT_PLACES_PER_BILLION = 11;

/** A published decimal in whole cents, by moving its point: no floating-point arithmetic, so no lost cent. */
const toCents = (published: string, places: number): number => {
  const [whole, fraction] = published.split(".");
  return Number(`${whole}${fraction.padEnd(places, "0")}`);
};

/** The answer for a reviewed file: its figures in cents, and only its checked links. */
export const buildFederalSpending = (file: FederalSpendingFile): FederalSpendingV1 => {
  const lawsOf = (area: AreaId) => {
    const covering = new Set(
      file.links.filter((link) => link.area === area && link.status === "checked").map((link) => link.bill),
    );
    return file.laws.flatMap(({ billGuid }) => {
      const parts = file.bills
        .filter((bill) => bill.law === billGuid && covering.has(bill.id))
        .map((bill) => bill.name);
      return parts.length > 0 ? [{ billGuid, parts }] : [];
    });
  };
  const areas = file.areas.map(({ id, name, sourceName, dollars }) => ({
    id,
    name,
    sourceName,
    amountCents: toCents(dollars, CENT_PLACES_PER_DOLLAR),
    laws: lawsOf(id),
  }));
  const named = new Set(areas.flatMap((area) => area.laws.map((law) => law.billGuid)));
  const { billions, fiscalYear, source } = file.whoDecides;

  return {
    fiscalYear: file.fiscalYear,
    totalCents: toCents(file.totalDollars, CENT_PLACES_PER_DOLLAR),
    areas: areas.sort((left, right) => right.amountCents - left.amountCents),
    laws: file.laws
      .filter((law) => named.has(law.billGuid))
      .map(({ billGuid, title, publicLaw, becameLawOn }) => ({ billGuid, title, publicLaw, becameLawOn })),
    whoDecides: {
      fiscalYear,
      totalCents: toCents(billions.total, CENT_PLACES_PER_BILLION),
      yearlyBillsCents: toCents(billions.yearlyBills, CENT_PLACES_PER_BILLION),
      lastingLawsCents: toCents(billions.lastingLaws, CENT_PLACES_PER_BILLION),
      interestCents: toCents(billions.interest, CENT_PLACES_PER_BILLION),
      source,
    },
    source: file.source,
  };
};

export const federalSpendingResponse = (): APIGatewayProxyResult => ({
  statusCode: 200,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(buildFederalSpending(FEDERAL_SPENDING_2026)),
});
