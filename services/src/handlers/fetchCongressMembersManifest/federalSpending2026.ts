import type { FederalSpendingFile, SpendingLink } from "./federalSpending";

/**
 * SPEND-1: fiscal year 2026 (October 1, 2025 to September 30, 2026), the figures GET /federal-spending serves. This is
 * the one reviewed file: every number and link here was read from the official page named beside it, on the day beside
 * it. Change it only from those pages, and check every line of `links` again for a new year.
 *
 * Which yearly law covers which area. No official list says so. A link is `checked` when two official sources agree:
 *
 * 1. The Congressional Budget Office's account table (`accountTable`) puts one of the account's lines, set in yearly
 *    bills, in the area, with at least $1 billion of budget authority for fiscal 2026. For Social Security and Medicare
 *    the table has the trust funds that pay the account, not the account, so the line is a trust fund's.
 * 2. The law itself gives that account at least $1 billion that can be used in fiscal 2026, in the part that the House
 *    Appropriations Committee's page (`bills[].page`) says covers its agency. Money the law opens on October 1, 2026 is
 *    fiscal 2027's and does not count.
 *
 * One account is enough, and the line names it. The two amounts need not match: the table is a February 2026 estimate
 * and also counts money from earlier laws. A new guarantee limit, or money an account takes in, counts by its size.
 * `tooSmall` links were read too and are under $1 billion in at least one of the two. `notConfirmed` links could not be
 * read. Neither is served: a missing law is better than a wrong one.
 *
 * What sets most of an area's money (project decision, 2026-12-27). `areasSetBy` holds two published figures for each
 * area, both for fiscal 2025, the latest finished year in the first table: its outlays set in yearly bills (White House
 * Office of Management and Budget, Historical Table 8.7) and all its outlays (U.S. Treasury, Monthly Treasury Statement,
 * Table 9). No result is written here. federalSpending.ts divides the first by the second: 60% or more is `yearlyBills`,
 * 40% or less is `lastingLaws`, anything between is `both`. It leaves out interest on the debt, money that comes back,
 * and an area whose total is not above zero.
 *
 * A share can be above 100%: lasting laws then took in more than they paid out that year, as when new estimates of
 * student loans lower what they are expected to cost. The cross-check was Table 8.5, outlays set by lasting laws: for
 * every area it lists on its own, its figure plus Table 8.7's gives the same result as Treasury's total. It groups four
 * areas as "All other" (science, natural resources, transportation and justice), so the total comes from Treasury.
 */

const READ_ON = "2026-12-23";
const SET_BY_READ_ON = "2026-12-27";

const lawText = (publicLaw: string) => ({
  url: `https://www.govinfo.gov/content/pkg/PLAW-${publicLaw}/html/PLAW-${publicLaw}.htm`,
  readOn: READ_ON,
});
const houseCommitteePage = (subcommittee: string) => ({
  url: `https://appropriations.house.gov/subcommittees/${subcommittee}/jurisdiction`,
  readOn: READ_ON,
});

const link =
  (status: SpendingLink["status"]) =>
  (
    area: SpendingLink["area"],
    bill: SpendingLink["bill"],
    account: string,
    lawDollars: number | null,
    cboMillions: number,
  ): SpendingLink => ({ area, bill, account, lawDollars, cboMillions, status });
const checked = link("checked");
const tooSmall = link("tooSmall");
const notConfirmed = link("notConfirmed");

export const FEDERAL_SPENDING_2026: FederalSpendingFile = {
  fiscalYear: 2026,

  // Table 9, "Fiscal Year to Date" net outlays in dollars, as Treasury publishes them:
  // https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/mts/mts_table_9?filter=record_date:eq:2026-09-30
  source: {
    publisher: "U.S. Treasury",
    title: "Monthly Treasury Statement, September 2026",
    url: "https://fiscaldata.treasury.gov/datasets/monthly-treasury-statement/",
    readOn: READ_ON,
  },
  totalDollars: "7395799983313.23",
  areas: [
    { id: "socialSecurity", name: "Social Security", sourceName: "Social Security", dollars: "1667097265194.46" },
    { id: "medicare", name: "Medicare", sourceName: "Medicare", dollars: "1072626018868.53" },
    { id: "netInterest", name: "Interest on the debt", sourceName: "Net Interest", dollars: "1051753969311.11" },
    { id: "health", name: "Medicaid and other health care", sourceName: "Health", dollars: "1025587234576.31" },
    { id: "nationalDefense", name: "National defense", sourceName: "National Defense", dollars: "965160356821.48" },
    {
      id: "incomeSecurity",
      name: "Income support and federal pensions",
      sourceName: "Income Security",
      dollars: "694224470394.36",
    },
    { id: "veterans", name: "Veterans", sourceName: "Veterans Benefits and Services", dollars: "416204104589.87" },
    { id: "transportation", name: "Transportation", sourceName: "Transportation", dollars: "142864249326.25" },
    {
      id: "justice",
      name: "Law enforcement, courts and prisons",
      sourceName: "Administration of Justice",
      dollars: "109915442478.90",
    },
    {
      id: "education",
      name: "Education, job training and social services",
      sourceName: "Education, Training, Employment, and Social Services",
      dollars: "107551403356.47",
    },
    {
      id: "communityDevelopment",
      name: "Disaster help and community development",
      sourceName: "Community and Regional Development",
      dollars: "62429584486.16",
    },
    {
      id: "naturalResources",
      name: "Land, water and the environment",
      sourceName: "Natural Resources and Environment",
      dollars: "57098136028.25",
    },
    { id: "agriculture", name: "Farming", sourceName: "Agriculture", dollars: "52566167744.02" },
    {
      id: "internationalAffairs",
      name: "Foreign affairs and aid",
      sourceName: "International Affairs",
      dollars: "48014568338.42",
    },
    {
      id: "science",
      name: "Science and space",
      sourceName: "General Science, Space, and Technology",
      dollars: "39876759073.93",
    },
    {
      id: "generalGovernment",
      name: "Running the government",
      sourceName: "General Government",
      dollars: "32343463387.61",
    },
    { id: "energy", name: "Energy", sourceName: "Energy", dollars: "20970860009.28" },
    {
      id: "commerceAndHousing",
      name: "Business, mail and housing loans",
      sourceName: "Commerce and Housing Credit",
      dollars: "-15465292145.92",
    },
    {
      id: "offsettingReceipts",
      name: "Money that comes back",
      sourceName: "Undistributed Offsetting Receipts",
      dollars: "-155018778526.26",
    },
  ],

  // Fiscal 2025, the latest year the office had finished: its rows outlays_total, outlays_discretionary, mand_total
  // (net of what those programs take in) and outlays_net_interest, in billions of dollars.
  whoDecides: {
    fiscalYear: 2025,
    source: {
      publisher: "Congressional Budget Office",
      title: "Historical Budget Data, February 2026",
      url: "https://github.com/US-CBO/cbo-data/blob/main/data/budget/historical_budget/annual_fy_2026-02.csv",
      readOn: READ_ON,
    },
    billions: { total: "7009.986", yearlyBills: "1872.425", lastingLaws: "4167.623", interest: "969.938" },
  },

  // Yearly bills: the table's 2025 column, in millions, on the line for the whole area ("Total national defense"). It has
  // no line for interest or for money that comes back. Totals: Table 9, "Fiscal Year to Date" net outlays in dollars:
  // https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/mts/mts_table_9?filter=record_date:eq:2025-09-30
  areasSetBy: {
    fiscalYear: 2025,
    source: {
      publisher: "Office of Management and Budget",
      title: "Historical Tables, Table 8.7",
      url: "https://www.whitehouse.gov/omb/information-resources/budget/historical-tables/",
      readOn: SET_BY_READ_ON,
    },
    table: {
      url: "https://www.whitehouse.gov/wp-content/uploads/2026/04/hist08z7_fy2027.xlsx",
      readOn: SET_BY_READ_ON,
    },
    totals: {
      url: "https://fiscaldata.treasury.gov/datasets/monthly-treasury-statement/",
      readOn: SET_BY_READ_ON,
    },
    areas: [
      { area: "socialSecurity", yearlyMillions: "5569", totalDollars: "1580685783033.83" },
      { area: "medicare", yearlyMillions: "9062", totalDollars: "996719243004.76" },
      { area: "netInterest", yearlyMillions: null, totalDollars: "970358886994.32" },
      { area: "health", yearlyMillions: "94584", totalDollars: "978877168639.95" },
      { area: "nationalDefense", yearlyMillions: "893581", totalDollars: "916648676662.05" },
      { area: "incomeSecurity", yearlyMillions: "113117", totalDollars: "701583598129.63" },
      { area: "veterans", yearlyMillions: "126041", totalDollars: "377161882980.59" },
      { area: "transportation", yearlyMillions: "145230", totalDollars: "145804369616.67" },
      { area: "justice", yearlyMillions: "79201", totalDollars: "85180458290.00" },
      { area: "education", yearlyMillions: "124637", totalDollars: "69194134949.41" },
      { area: "communityDevelopment", yearlyMillions: "64706", totalDollars: "84529870131.32" },
      { area: "naturalResources", yearlyMillions: "63349", totalDollars: "88312257165.92" },
      { area: "agriculture", yearlyMillions: "25587", totalDollars: "49337681356.37" },
      { area: "internationalAffairs", yearlyMillions: "60717", totalDollars: "45169891179.70" },
      { area: "science", yearlyMillions: "41452", totalDollars: "42084437535.94" },
      { area: "generalGovernment", yearlyMillions: "20952", totalDollars: "36278602219.52" },
      { area: "energy", yearlyMillions: "9888", totalDollars: "20892010637.80" },
      { area: "commerceAndHousing", yearlyMillions: "-2580", totalDollars: "-28620513919.81" },
      { area: "offsettingReceipts", yearlyMillions: null, totalDollars: "-150224771558.67" },
    ],
  },

  // Titles, public law numbers and dates: the laws' own text and their govinfo bill status records.
  laws: [
    {
      billGuid: "BILLS-119hr5371",
      title:
        "Continuing Appropriations, Agriculture, Legislative Branch, Military Construction and Veterans Affairs, and Extensions Act, 2026",
      publicLaw: "119-37",
      becameLawOn: "2025-11-12",
      text: lawText("119publ37"),
    },
    {
      billGuid: "BILLS-119hr6938",
      title:
        "Commerce, Justice, Science; Energy and Water Development; and Interior and Environment Appropriations Act, 2026",
      publicLaw: "119-74",
      becameLawOn: "2026-01-23",
      text: lawText("119publ74"),
    },
    {
      billGuid: "BILLS-119hr7148",
      title: "Consolidated Appropriations Act, 2026",
      publicLaw: "119-75",
      becameLawOn: "2026-02-03",
      text: lawText("119publ75"),
    },
    {
      billGuid: "BILLS-119hr7147",
      title: "Homeland Security and Further Additional Continuing Appropriations Act, 2026",
      publicLaw: "119-86",
      becameLawOn: "2026-04-30",
      text: lawText("119publ86"),
    },
  ],

  // The twelve yearly spending bills, the law each one became part of, and the committee's page on what it covers.
  bills: [
    {
      id: "agriculture",
      name: "Agriculture, Rural Development, and Food and Drug Administration",
      law: "BILLS-119hr5371",
      page: houseCommitteePage("agriculture-rural-development-food-and-drug-administration-and-related-agencies"),
    },
    {
      id: "legislativeBranch",
      name: "Legislative Branch",
      law: "BILLS-119hr5371",
      page: houseCommitteePage("legislative-branch-0"),
    },
    {
      id: "militaryConstructionVeterans",
      name: "Military Construction and Veterans Affairs",
      law: "BILLS-119hr5371",
      page: houseCommitteePage("military-construction-veterans-affairs-and-related-agencies"),
    },
    {
      id: "commerceJusticeScience",
      name: "Commerce, Justice, Science",
      law: "BILLS-119hr6938",
      page: houseCommitteePage("commerce-justice-science-and-related-agencies-0"),
    },
    {
      id: "energyWater",
      name: "Energy and Water Development",
      law: "BILLS-119hr6938",
      page: houseCommitteePage("energy-and-water-development-and-related-agencies-0"),
    },
    {
      id: "interiorEnvironment",
      name: "Interior and Environment",
      law: "BILLS-119hr6938",
      page: houseCommitteePage("interior-environment-and-related-agencies-0"),
    },
    { id: "defense", name: "Defense", law: "BILLS-119hr7148", page: houseCommitteePage("defense-0") },
    {
      id: "laborHealthEducation",
      name: "Labor, Health and Human Services, and Education",
      law: "BILLS-119hr7148",
      page: houseCommitteePage("labor-health-and-human-services-education-and-related-agencies"),
    },
    {
      id: "transportationHousing",
      name: "Transportation, and Housing and Urban Development",
      law: "BILLS-119hr7148",
      page: houseCommitteePage("transportation-housing-and-urban-development-and-related-agencies"),
    },
    {
      id: "financialServices",
      name: "Financial Services and General Government",
      law: "BILLS-119hr7148",
      page: houseCommitteePage("financial-services-and-general-government-0"),
    },
    {
      id: "stateDepartment",
      name: "National Security and Department of State",
      law: "BILLS-119hr7148",
      page: houseCommitteePage("national-security-department-state-and-related-programs"),
    },
    {
      id: "homelandSecurity",
      name: "Homeland Security",
      law: "BILLS-119hr7147",
      page: houseCommitteePage("homeland-security-0"),
    },
  ],

  // Budget authority by account and budget function for fiscal 2026, in millions (lines marked Discretionary).
  accountTable: {
    url: "https://github.com/US-CBO/cbo-data/blob/main/data/budget/spending_detail/annual_fy_2026-02.csv",
    readOn: READ_ON,
  },

  // Area, bill, the account that shows it, its fiscal 2026 dollars in the law, and its millions in the account table.
  links: [
    // The law caps what the agency may spend from the trust funds to run its programs. The table's line is the yearly
    // part of the Federal Old-age and Survivors Insurance Trust Fund.
    checked("socialSecurity", "laborHealthEducation", "Limitation on administrative expenses", 14_671_978_000, 3_837),
    // The law takes this account's money from Medicare's two main trust funds. The table's line is the yearly part of one
    // of them, the Federal Supplementary Medical Insurance Trust Fund. It is more than the whole account, because it
    // holds other running costs too.
    checked("medicare", "laborHealthEducation", "Program management", 3_669_744_000, 4_088),

    checked("health", "laborHealthEducation", "National Cancer Institute", 7_352_159_000, 7_224),
    // The law's amount includes the fees that companies pay the agency.
    checked("health", "agriculture", "Food and Drug Administration, salaries and expenses", 6_957_972_000, 3_425),
    // Paid a year ahead: this law's $4,789,731,000 for the account opens on October 1, 2026, and most of the table's
    // amount is from the law before it. The law also pays the agency's contract support costs for fiscal 2026 ($1,383
    // million in the table), but as "such sums as may be necessary", an amount it does not state.
    tooSmall("health", "interiorEnvironment", "Indian health services", 331_695_000, 5_099),

    checked("nationalDefense", "defense", "Military personnel, Army", 54_538_366_000, 51_181),
    checked("nationalDefense", "energyWater", "Weapons activities", 20_378_000_000, 19_293),
    // The table counts part of the FBI's account as defense and part as justice.
    checked("nationalDefense", "commerceJusticeScience", "FBI, salaries and expenses", 10_609_456_000, 6_326),
    checked(
      "nationalDefense",
      "militaryConstructionVeterans",
      "Military construction, Navy and Marine Corps",
      5_725_724_000,
      5_761,
    ),
    checked(
      "nationalDefense",
      "homelandSecurity",
      "Cybersecurity and Infrastructure Security Agency",
      2_218_634_000,
      2_124,
    ),
    tooSmall("nationalDefense", "transportationHousing", "Maritime security program", 390_000_000, 318),

    checked("incomeSecurity", "transportationHousing", "Tenant-based rental assistance", 34_438_557_000, 36_069),
    checked("incomeSecurity", "agriculture", "Nutrition program for women, infants and children", 8_200_000_000, 8_200),
    checked("incomeSecurity", "laborHealthEducation", "Low income home energy assistance", 4_045_000_000, 4_125),

    checked(
      "veterans",
      "militaryConstructionVeterans",
      "Veterans Benefits Administration, general operating expenses",
      3_881_000_000,
      3_881,
    ),

    checked("transportation", "transportationHousing", "Federal Aviation Administration", 13_710_000_000, 12_093),
    checked("transportation", "homelandSecurity", "Transportation Security Administration", 10_635_434_000, 7_725),
    tooSmall("transportation", "commerceJusticeScience", "NASA, aeronautics", 935_000_000, 935),

    checked("justice", "homelandSecurity", "Customs and Border Protection, operations", 11_083_012_000, 18_092),
    checked("justice", "commerceJusticeScience", "Federal Prison System", 8_100_000_000, 8_385),
    checked("justice", "financialServices", "Courts of appeals and district courts", 6_127_055_000, 5_995),

    // The law's $15,490,264,000 less the $9,283,383,000 that opens on October 1, 2026.
    checked("education", "laborHealthEducation", "Special education", 6_206_881_000, 15_467),
    checked("education", "interiorEnvironment", "Operation of Indian education programs", 1_131_617_000, 1_132),
    tooSmall("education", "legislativeBranch", "Library of Congress, salaries and expenses", 592_411_000, 592),

    checked("communityDevelopment", "homelandSecurity", "Disaster Relief Fund", 26_367_000_000, 22_709),
    checked("communityDevelopment", "transportationHousing", "Community development fund", 6_995_244_120, 3_430),
    checked("communityDevelopment", "interiorEnvironment", "Operation of Indian programs", 1_933_200_000, 1_611),
    tooSmall("communityDevelopment", "agriculture", "Rural community facilities program", 677_160_846, 630),
    tooSmall("communityDevelopment", "commerceJusticeScience", "Economic development assistance", 400_000_000, 370),
    tooSmall("communityDevelopment", "energyWater", "Appalachian Regional Commission", 200_000_000, 400),
    // Its larger line is the Small Business Administration's disaster loans. That line was past the end of the text
    // that could be read.
    notConfirmed("communityDevelopment", "financialServices", "Disaster loans program account", null, 404),

    checked(
      "naturalResources",
      "energyWater",
      "Army Corps of Engineers, operation and maintenance",
      6_013_217_000,
      2_900,
    ),
    checked("naturalResources", "commerceJusticeScience", "NOAA, operations and research", 4_540_392_000, 5_286),
    checked("naturalResources", "interiorEnvironment", "EPA, state and tribal assistance", 4_409_609_000, 15_952),
    tooSmall("naturalResources", "agriculture", "Conservation operations", 850_000_000, 820),

    checked("agriculture", "agriculture", "Agricultural Research Service", 1_793_063_000, 1_793),

    // The law's text could be read only up to the part before this one. The amount is the Senate Appropriations
    // Committee's, February 3, 2026:
    // https://www.appropriations.senate.gov/news/majority/congress-approves-fy-2026-national-security-department-of-state-appropriations-bill
    checked("internationalAffairs", "stateDepartment", "Diplomatic programs", 9_300_000_000, 9_413),
    checked("internationalAffairs", "agriculture", "Food for Peace Title II grants", 1_200_000_000, 1_200),

    checked("science", "energyWater", "Department of Energy, science", 8_400_000_000, 8_240),
    checked("science", "commerceJusticeScience", "NASA, science", 7_250_000_000, 7_334),

    checked("generalGovernment", "financialServices", "Internal Revenue Service, enforcement", 4_999_000_000, 4_684),
    checked("generalGovernment", "legislativeBranch", "House of Representatives", 2_083_055_000, 2_083),

    checked("energy", "energyWater", "Energy efficiency and renewable energy", 3_100_000_000, 2_655),

    checked("commerceAndHousing", "commerceJusticeScience", "Periodic censuses and programs", 1_171_849_000, 1_054),
    // The law's amount is the most the agency may newly insure. The table's is what those loans bring in.
    checked("commerceAndHousing", "transportationHousing", "FHA mortgage insurance", 400_000_000_000, -8_547),
    tooSmall("commerceAndHousing", "financialServices", "Small Business Administration", 323_118_000, 361),
    // The law's amount is the most the agency may newly guarantee: $25 billion of single-family loans and $400 million
    // of apartment loans. The table's is what the fund's loans cost.
    tooSmall("commerceAndHousing", "agriculture", "Rural housing insurance fund", 25_400_000_000, 487),
  ],
};
