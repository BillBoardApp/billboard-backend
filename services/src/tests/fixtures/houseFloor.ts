// The House's two public files in their real shape (docs.house.gov/billsthisweek and clerk.house.gov/floor, read in
// December 2026), made by hand: only the parts the parsers look at, and one of each part they must step over.

export interface ListedItem {
  legisNum: string;
  /** Eastern time without a zone, as the House writes it. */
  published?: string;
  removed?: string;
}

const listedItem = ({ legisNum, published = "2026-12-16T18:51:07.903", removed = "" }: ListedItem, at: number) => `
      <floor-item id="${410002 + at}" add-date="${published}" remove-date="${removed}" sort-order="${at + 1}" publish-date="${published}">
        ${legisNum === "" ? "<legis-num />" : `<legis-num>${legisNum}</legis-num>`}
        <floor-text>A bill to amend the Act of H.R. 9999, and for other purposes </floor-text>
        <files>
          <file doc-url="https://www.congress.gov/119/bills/hr9998/BILLS-119hr9998eh.pdf" doc-type="PDF" add-date="${published}" sort-order="1" publish-date="${published}" />
        </files>
      </floor-item>`;

/** The list of a week (its Monday), one item per bill number as the House spells it. */
export const houseWeekXml = (weekOf: string, items: ReadonlyArray<string | ListedItem>): string => {
  const listed = items.map((item, at) => listedItem(typeof item === "string" ? { legisNum: item } : item, at));
  return `<floorschedule congress-num="119" week-date="${weekOf}" create-date="2026-12-16T18:41:37.373" orig-publish-date="2026-12-16T18:51:07.903" update-date="2026-12-20T15:46:57.080">
  <current-status>R</current-status>
  <language>en-us</language>
  <publish-dates>
    <publish-date date="2026-12-16T18:51:07.903" />
  </publish-dates>
  <category type="Items that may be considered under suspension of the rules" sort-order="1">
    <floor-items>${listed.slice(0, 1).join("")}
    </floor-items>
  </category>
  <category type="Items that may be considered" sort-order="3">
    <floor-items>${listed.slice(1).join("")}
    </floor-items>
  </category>
</floorschedule>
`;
};

export interface FloorStep {
  bill?: string;
  /** Eastern time as the Clerk writes it: 20261221T10:07:58. */
  at: string;
  text: string;
}

/** The House's meetings before and after a day, as the Clerk writes them: 20261217T09:00:00, 20261221T09:00. */
export interface OtherMeetings {
  before?: string;
  next?: string;
}

/** The Clerk's record of one day (20261221), newest step first as the Clerk writes it. */
export const houseDayXml = (
  day: string,
  steps: readonly FloorStep[],
  finished = false,
  { before = "", next = "" }: OtherMeetings = {},
): string => `<?xml version="1.0" encoding="UTF-8"?>
<legislative_activity>
<legislative_header>CURRENT HOUSE FLOOR PROCEEDINGS</legislative_header>
<legislative_day date="${day}" previous-legislative-day-convened="${before}">LEGISLATIVE DAY </legislative_day>
<legislative_congress congress="119" session="2"> 119TH CONGRESS - SECOND SESSION </legislative_congress>
<floor_actions>
<legislative_day_finished next-legislative-day-convenes="${next}">${finished ? "Yes" : "No"}</legislative_day_finished>
${steps
  .map(
    ({ bill, at, text }) => `<floor_action act-id="H00000" update-date-time="${at.slice(0, 14)}" unique-id="1">
<action_time for-search="${at}">10:07:58 A.M. -</action_time>
${bill ? `<action_item>${bill}</action_item>\n` : ""}<action_description>
${text}
</action_description>
</floor_action>`,
  )
  .join("\n")}
</floor_actions>
</legislative_activity>
`;
