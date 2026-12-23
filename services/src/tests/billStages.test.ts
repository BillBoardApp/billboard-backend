import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BILL_STAGE_TABLE_V1, BILL_STAGE_VALUES_V1, type BillStageV1 } from "../contracts";
import { chamberPassageDates, deriveBillStatusFromActions, deriveBillVetoedFromActions } from "../shared/billOutcomes";
import { billStageFacts, billStageGroup, isFloorStep, type BillStageFacts } from "../shared/billStages";

/*
 * How far a bill got (STAGE-VIEW). The action lists are written after congress.gov's own lines and codes, newest first,
 * cut down to the lines that matter. `stageOf` works the row's other facts out as CreateBillsManifest does.
 */

type Action = { actionCode?: string; actionDate: string; text: string; type: string };

const line = (actionDate: string, type: string, actionCode: string | undefined, text: string): Action => ({
  actionDate,
  type,
  text,
  ...(actionCode ? { actionCode } : {}),
});
const introducedHouse = (day: string) => line(day, "IntroReferral", "Intro-H", "Introduced in House");
const introducedSenate = (day: string) => line(day, "IntroReferral", "10000", "Introduced in Senate");
const housePassed = (day: string, how: string) => line(day, "Floor", "8000", `Passed/agreed to in House: ${how}`);
const senatePassed = (day: string, how: string) => line(day, "Floor", "17000", `Passed/agreed to in Senate: ${how}`);
const HOUSE_BY_VOICE = "On motion to suspend the rules and pass the bill Agreed to by voice vote.";
const SENATE_UNCHANGED = "Passed Senate without amendment by Unanimous Consent.";
const messageToHouse = (day: string) => line(day, "Floor", undefined, "Message on Senate action sent to the House.");
const messageToSenate = (day: string, what: string) =>
  line(day, "Floor", undefined, `Message on House action received in Senate and at desk: ${what}.`);
const houseAnswers = (day: string, how: string) =>
  line(day, "NotUsed", "19500", `Resolving differences -- House actions: ${how}`);
const senateAnswers = (day: string, how: string) =>
  line(day, "NotUsed", "20500", `Resolving differences -- Senate actions: ${how}`);
const presented = (day: string) => [
  line(day, "Floor", "E20000", "Presented to President."),
  line(day, "President", "28000", "Presented to President."),
];
const becameLaw = (day: string) => [
  line(day, "President", "E40000", "Became Public Law No: 119-90."),
  line(day, "BecameLaw", "36000", "Became Public Law No: 119-90."),
  line(day, "President", "E30000", "Signed by President."),
  line(day, "BecameLaw", "36000", "Signed by President."),
];
const vetoedLine = (day: string) => line(day, "President", "31000", "Vetoed by President.");

const stageOf = (billType: string, actions: Action[], given: { billStatus?: string } = {}): BillStageFacts =>
  billStageFacts({
    billType,
    billStatus: given.billStatus ?? deriveBillStatusFromActions(actions),
    vetoed: deriveBillVetoedFromActions(actions),
    passages: chamberPassageDates(actions),
    introducedDate: actions.at(-1)?.actionDate ?? null,
    actions,
  });

describe("billStageFacts (STAGE-VIEW)", () => {
  describe("before a floor vote", () => {
    const referred = [
      line("2026-02-10", "IntroReferral", "H11100", "Referred to the House Committee on Energy and Commerce."),
      introducedHouse("2026-02-10"),
    ];

    it("leaves a bill with its committee from the day it was introduced, whatever the committee does", () => {
      expect(stageOf("hr", referred)).toEqual({ stage: "committee", stageOn: "2026-02-10" });
      const ordered = [
        line("2026-03-05", "Committee", "H19000", "Ordered to be Reported by Voice Vote."),
        line("2026-03-05", "Committee", "H15001", "Committee Consideration and Mark-up Session Held"),
        ...referred,
      ];
      expect(stageOf("hr", ordered)).toEqual({ stage: "committee", stageOn: "2026-02-10" });
    });

    it.each([
      ["5000", "Reported by the Committee on Ways and Means. H. Rept. 119-7."],
      ["H12200", "Reported by the Committee on Ways and Means. H. Rept. 119-7."],
      ["14000", "Committee on the Judiciary. Reported by Senator Smith with an amendment. Without written report."],
      ["1010", "The House Committee on the Budget reported an original measure, H. Rept. 119-4, by Mr. Smith."],
      ["H12100", "The House Committee on the Budget reported an original measure, H. Rept. 119-4, by Mr. Smith."],
    ])("calls a bill reported once a committee sends it on (%s)", (code, text) => {
      expect(stageOf("hr", [line("2026-03-09", "Committee", code, text), ...referred])).toEqual({
        stage: "reported",
        stageOn: "2026-03-09",
      });
    });

    it.each([
      ["H12410", "Placed on the Union Calendar, Calendar No. 27."],
      ["H12420", "Placed on the House Calendar, Calendar No. 8."],
      [undefined, "Placed on Senate Legislative Calendar under General Orders. Calendar No. 38."],
    ])("calls a bill on a calendar ready for a vote (%s)", (code, text) => {
      const type = code === "H12420" ? "Committee" : "Calendars";
      const actions = [
        line("2026-03-09", type, code, text),
        line("2026-03-09", "Committee", "5000", "Reported by the Committee on Ways and Means. H. Rept. 119-7."),
        ...referred,
      ];
      expect(stageOf("hr", actions)).toEqual({ stage: "calendar", stageOn: "2026-03-09" });
    });

    it("counts a joint resolution that petition took from its committee as on the calendar, and its vote to proceed", () => {
      const actions = [
        line("2026-04-15", "Floor", undefined, "Motion to proceed to consideration of measure rejected in Senate."),
        line("2026-03-20", "Calendars", undefined, "Placed on Senate Legislative Calendar under General Orders."),
        line("2026-03-20", "Discharge", undefined, "Senate Committee on Finance discharged, by petition."),
        line("2026-03-20", "Committee", "14500", "Senate Committee on Finance discharged, by petition."),
        introducedSenate("2026-02-10"),
      ];
      expect(stageOf("sjres", actions)).toEqual({
        stage: "calendar",
        stageOn: "2026-03-20",
        lastFloorOn: "2026-04-15",
      });
      // Discharged and not on a calendar: no chamber can take it up yet. A petition is no vote, so no floor step.
      expect(stageOf("sjres", actions.slice(2))).toEqual({ stage: "committee", stageOn: "2026-02-10" });
    });

    describe("a measure its chamber put aside", () => {
      const onHouseCalendar = [
        line("2025-04-07", "Committee", "H12420", "Placed on the House Calendar, Calendar No. 18."),
        introducedHouse("2025-04-07"),
      ];

      it("takes a bill the Senate postponed for good off the calendar", () => {
        const actions = [
          line("2026-05-20", "Floor", undefined, "Indefinitely postponed by Senate by Unanimous Consent."),
          line("2026-03-20", "Calendars", undefined, "Placed on Senate Legislative Calendar under General Orders."),
          introducedSenate("2026-02-10"),
        ];
        expect(stageOf("sjres", actions)).toEqual({ stage: "committee", stageOn: "2026-02-10" });
      });

      it.each([
        "Pursuant to the provisions of H. Res. 672, H. Res. 598 is laid on the table.",
        "Laid on the table.",
        "UNANIMOUS CONSENT REQUEST - Mr. Smith asked unanimous consent that H. Res. 1377 be laid on the table. " +
          "Agreed to without objection.",
      ])("takes a resolution the House tabled without a vote on it off the calendar: %s", (text) => {
        const tabled = line("2025-09-03", "Floor", "H30000", text);
        expect(stageOf("hres", [tabled, ...onHouseCalendar])).toMatchObject({
          stage: "committee",
          stageOn: "2025-04-07",
        });
      });

      it.each([
        "On motion to table Agreed to by the Yeas and Nays: 215 - 207, 2 Present (Roll no. 223).",
        "On motion to table Agreed to by voice vote.",
      ])("counts a resolution the House voted to table as tabled, that day: %s", (text) => {
        // As the House's own lines end: the paperwork after the vote is the latest line.
        const paperwork = line(
          "2025-09-03",
          "Floor",
          "H38310",
          "Motion to reconsider laid on the table Agreed to without objection.",
        );
        const tabled = line("2025-09-03", "Floor", "H30000", text);
        expect(stageOf("hres", [paperwork, tabled, ...onHouseCalendar])).toMatchObject({
          stage: "tabled",
          stageOn: "2025-09-03",
        });
      });

      it("keeps the vote on the measure itself when the House also tabled a motion about it", () => {
        const tabledMotion = line("2025-09-03", "Floor", "H30000", "On motion to table Agreed to by voice vote.");
        const failed = line(
          "2025-09-04",
          "Floor",
          "9000",
          "Failed of passage/not agreed to in House: On agreeing to the resolution Failed by voice vote.",
        );
        expect(stageOf("hres", [failed, tabledMotion, ...onHouseCalendar]).stage).toBe("failed");
      });

      it.each([
        "Motion to reconsider laid on the table Agreed to without objection.",
        "On motion to table Failed by the Yeas and Nays: 207 - 215 (Roll no. 223).",
        "On motion to table the appeal of the ruling of the Chair Agreed to by the Yeas and Nays: 215 - 207.",
        "Motion to table the point of order that the measure is not privileged agreed to in Senate by Yea-Nay Vote.",
        "UNANIMOUS CONSENT REQUEST - Mr. Smith asked unanimous consent that the motion to reconsider be laid on the " +
          "table. Agreed to without objection.",
        // The rule for H.J. Res. 104's debate tabled another resolution, and says so in H.J. Res. 104's own list.
        "Rule provides for consideration of H.R. 4553 and H.J. Res. 104. The resolution further provides that " +
          "H. Res. 668 is adopted, and H. Res. 598 is laid on the table.",
      ])("keeps a bill on the calendar when something else was tabled, or the motion lost: %s", (text) => {
        const other = line("2025-09-03", "Floor", "H8D000", text);
        expect(stageOf("hjres", [other, ...onHouseCalendar])).toMatchObject({
          stage: "calendar",
          stageOn: "2025-04-07",
        });
      });
    });

    it("keeps a bill that fell short of two thirds under suspension where it was: it can come back", () => {
      const actions = [
        line(
          "2026-06-02",
          "Floor",
          "9000",
          "Failed of passage/not agreed to in House On motion to suspend the rules and pass the bill Failed by the " +
            "Yeas and Nays: (2/3 required): 250 - 180 (Roll no. 61).",
        ),
        line("2026-06-02", "Floor", "H30300", "Mr. Smith moved to suspend the rules and pass the bill."),
        ...referred,
      ];
      expect(stageOf("hr", actions)).toEqual({
        stage: "committee",
        stageOn: "2026-02-10",
        lastFloorOn: "2026-06-02",
      });
    });
  });

  describe("one chamber", () => {
    it("names the chamber that passed it, on a calendar of the other chamber or not", () => {
      const house = [housePassed("2026-03-10", HOUSE_BY_VOICE), introducedHouse("2026-02-10")];
      expect(stageOf("hr", house)).toEqual({
        stage: "passed_house",
        stageOn: "2026-03-10",
        lastFloorOn: "2026-03-10",
      });
      const onSenateCalendar = [
        line("2026-04-01", "Calendars", undefined, "Received in the Senate. Read twice. Placed on Senate Legislative"),
        ...house,
      ];
      expect(stageOf("hr", onSenateCalendar).stage).toBe("passed_house");
      // A row of March 2026 still has the slug for its type.
      expect(stageOf("house-bill", house).stage).toBe("passed_house");

      const senate = [senatePassed("2026-03-12", SENATE_UNCHANGED), introducedSenate("2026-02-10")];
      const heldAtDesk = [
        line("2026-03-16", "Floor", "H15000", "Held at the desk."),
        line("2026-03-16", "Floor", "H14000", "Received in the House."),
        messageToHouse("2026-03-13"),
        ...senate,
      ];
      expect(stageOf("s", heldAtDesk)).toEqual({
        stage: "passed_senate",
        stageOn: "2026-03-12",
        lastFloorOn: "2026-03-12",
      });
    });

    it("calls a simple resolution its chamber agreed to adopted: it goes no further", () => {
      const agreed = "On agreeing to the resolution Agreed to by the Yeas and Nays: 217 - 206 (Roll no. 40).";
      expect(stageOf("hres", [housePassed("2026-02-12", agreed), introducedHouse("2026-02-10")])).toEqual({
        stage: "adopted",
        stageOn: "2026-02-12",
        lastFloorOn: "2026-02-12",
      });
      const submitted =
        "Submitted in the Senate, considered, and agreed to without amendment and with a preamble by Unanimous Consent.";
      expect(stageOf("sres", [senatePassed("2026-02-12", submitted), introducedSenate("2026-02-12")]).stage).toBe(
        "adopted",
      );
    });

    it("calls a concurrent resolution one chamber agreed to passed by that chamber: it needs both", () => {
      const agreed = "On agreeing to the resolution Agreed to by voice vote.";
      expect(stageOf("hconres", [housePassed("2026-02-12", agreed), introducedHouse("2026-02-10")]).stage).toBe(
        "passed_house",
      );
    });
  });

  describe("both chambers", () => {
    const passedHouse = [housePassed("2026-03-10", HOUSE_BY_VOICE), introducedHouse("2026-02-10")];
    const changedBySenate = [
      messageToHouse("2026-04-03"),
      senatePassed("2026-04-02", "Passed Senate with an amendment by Yea-Nay Vote. 51 - 48. Record Vote Number: 411."),
      ...passedHouse,
    ];

    it("calls a bill the second chamber did not change passed by both from that vote", () => {
      const actions = [messageToHouse("2026-04-03"), senatePassed("2026-04-02", SENATE_UNCHANGED), ...passedHouse];
      expect(stageOf("hr", actions)).toEqual({
        stage: "passed_both",
        stageOn: "2026-04-02",
        lastFloorOn: "2026-04-02",
      });
      // A preamble the Senate left as it was is no change.
      const withPreamble = "Resolution agreed to in Senate without amendment and with a preamble by Unanimous Consent.";
      expect(stageOf("hconres", [senatePassed("2026-04-02", withPreamble), ...passedHouse]).stage).toBe("passed_both");
    });

    it("asks only the second chamber whether it changed the bill: what the first changed, the second voted on", () => {
      const asAmended = "On motion to suspend the rules and pass the bill, as amended Agreed to by voice vote.";
      const houseFirst = [senatePassed("2026-04-02", SENATE_UNCHANGED), housePassed("2026-03-10", asAmended)];
      expect(stageOf("hr", [...houseFirst, introducedHouse("2026-02-10")])).toMatchObject({
        stage: "passed_both",
        stageOn: "2026-04-02",
      });
      const changedInSenate = "Passed Senate with an amendment by Unanimous Consent.";
      const senateFirst = [housePassed("2026-04-02", HOUSE_BY_VOICE), senatePassed("2026-03-10", changedInSenate)];
      expect(stageOf("s", [...senateFirst, introducedSenate("2026-02-10")])).toMatchObject({
        stage: "passed_both",
        stageOn: "2026-04-02",
      });
    });

    it("needs neither the President nor a law line for a concurrent resolution or a constitutional amendment", () => {
      const agreed = "Resolution agreed to in Senate without amendment by Voice Vote.";
      const actions = [
        senatePassed("2026-04-02", agreed),
        housePassed("2026-03-10", "On agreeing to the resolution Agreed to by voice vote."),
        introducedHouse("2026-02-10"),
      ];
      for (const type of ["hconres", "hjres"]) expect(stageOf(type, actions).stage).toBe("passed_both");
    });

    it.each([
      "Passed Senate with amendments by Unanimous Consent.",
      "Passed Senate with an amendment and an amendment to the Title by Yea-Nay Vote. 86 - 11.",
      "Passed Senate under the order of 8/1/2025, having achieved 60 votes in the affirmative, with an amendment by " +
        "Yea-Nay Vote. 87 - 9. Record Vote Number: 480.",
      "Resolution agreed to in Senate with an amended preamble by Unanimous Consent.",
      "Resolution agreed to in Senate without amendment and an amended preamble by Unanimous Consent.",
    ])("says the texts differ when the Senate says it changed the bill: %s", (text) => {
      expect(stageOf("hr", [senatePassed("2026-04-02", text), ...passedHouse])).toEqual({
        stage: "passed_both_differ",
        stageOn: "2026-04-02",
        lastFloorOn: "2026-04-02",
      });
    });

    describe("a Senate bill the House changed", () => {
      const senateFirst = [senatePassed("2026-03-12", SENATE_UNCHANGED), introducedSenate("2026-02-10")];

      it("reads the House's own words under suspension", () => {
        const amended = "On motion to suspend the rules and pass the bill, as amended Agreed to by voice vote.";
        expect(stageOf("s", [housePassed("2026-05-01", amended), ...senateFirst]).stage).toBe("passed_both_differ");
        expect(stageOf("s", [housePassed("2026-05-01", HOUSE_BY_VOICE), ...senateFirst]).stage).toBe("passed_both");
      });

      it("reads the Senate's message when the House changed it under a rule, whose passage line does not say so", () => {
        const byRule = "On passage Passed by the Yeas and Nays: 218 - 213 (Roll no. 69).";
        const actions = [
          line("2026-05-20", "Floor", undefined, "Considered by Senate (Message from the House considered)."),
          messageToSenate("2026-05-02", "House amendment to Senate bill"),
          housePassed("2026-05-01", byRule),
          ...senateFirst,
        ];
        expect(stageOf("s", actions)).toEqual({
          stage: "passed_both_differ",
          stageOn: "2026-05-01",
          lastFloorOn: "2026-05-20",
        });
        expect(stageOf("s", [housePassed("2026-05-01", byRule), ...senateFirst]).stage).toBe("passed_both");
      });

      it("reads the House's own line for that vote, which can name the new text first (S. 1383)", () => {
        const vote = "On passage Passed by the Yeas and Nays: 218 - 213 (Roll no. 69).";
        const ownLine = (note: string) => line("2026-02-11", "Floor", "H37100", `${vote} (${note}: CR H2138-2141)`);
        const newText = ownLine("text of amendment in the nature of a substitute");
        const passed = [housePassed("2026-02-11", vote), ...senateFirst];
        expect(stageOf("s", [newText, ...passed])).toMatchObject({
          stage: "passed_both_differ",
          stageOn: "2026-02-11",
        });
        expect(stageOf("s", [ownLine("text"), ...passed]).stage).toBe("passed_both");
        // On a House bill the same line is the first chamber's: the Senate voted on that text.
        const houseFirst = [senatePassed("2026-04-02", SENATE_UNCHANGED), newText, housePassed("2026-02-11", vote)];
        expect(stageOf("hr", houseFirst).stage).toBe("passed_both");
      });
    });

    it("counts them as one text from the day the first chamber agrees to the changes, before the President has it", () => {
      const agrees =
        "On motion that the House suspend the rules and agree to the Senate amendment Agreed to by the Yeas and " +
        "Nays: (2/3 required): 413 - 9 (Roll no. 367).";
      expect(stageOf("hr", [houseAnswers("2026-04-20", agrees), ...changedBySenate])).toEqual({
        stage: "passed_both",
        stageOn: "2026-04-20",
        lastFloorOn: "2026-04-20",
      });
      const byRule = line("2026-04-20", "Floor", "H1B000", "House agreed to Senate amendment pursuant to H. Res. 590.");
      expect(stageOf("hr", [byRule, ...changedBySenate])).toMatchObject({
        stage: "passed_both",
        stageOn: "2026-04-20",
      });
    });

    it.each([
      [
        "an agreement under a 60-vote order",
        "Senate agreed, under the order of 12/20/2026, having achieved 60 votes in the affirmative, to the House " +
          "amendment to S. 1353 by Yea-Nay Vote. 73 - 25. Record Vote Number: 339.",
        true,
      ],
      [
        "a chamber that gives up its own changes",
        "On motion that the House suspend the rules and recede from the House amendment to the Senate amendment to " +
          "H.R. 7147, and concur in the Senate amendment Agreed to by voice vote.",
        true,
      ],
      ["a failed motion to agree", "On motion that the House agree to the Senate amendment Failed: 216 - 208.", false],
      ["more changes", "House agreed to Senate amendment with amendment pursuant to H. Res. 1689", false],
      [
        "more changes from the Senate",
        "Senate concurred in the House amendment to the Senate amendment with an amendment (SA 5823) by Yea-Nay Vote.",
        false,
      ],
      [
        "a request for a conference",
        "On motion that the House disagree to the Senate amendment, and request a conference Agreed to by voice vote.",
        false,
      ],
      ["a motion on the conference", "On motion that the House instruct conferees Failed: 211 - 213.", false],
      ["a motion to table", "On motion to table the motion to agree to the Senate amendment Agreed to.", false],
      ["a vote to agree that lost", "Senate not agreed to the House amendment by Yea-Nay Vote. 47 - 52.", false],
    ])("tells an answer that settles the text from one that does not: %s", (_label, text, settles) => {
      const answers = text.startsWith("Senate") ? senateAnswers : houseAnswers;
      expect(stageOf("hr", [answers("2026-04-20", text), ...changedBySenate]).stage).toBe(
        settles ? "passed_both" : "passed_both_differ",
      );
    });

    it("follows H.R. 7147: changed by both in turn, settled a month later, then law", () => {
      const settled =
        "On motion that the House suspend the rules and recede from the House amendment to the Senate amendment to " +
        "H.R. 7147, and concur in the Senate amendment Agreed to by voice vote.";
      const back = [
        messageToSenate("2026-04-02", "House amendment to Senate amendment"),
        houseAnswers("2026-03-27", "House agreed to Senate amendment with amendment pursuant to H. Res. 1142"),
        senatePassed("2026-03-27", "Passed Senate with an amendment by Voice Vote."),
        housePassed("2026-01-22", "On passage Passed by the Yeas and Nays: 220 - 207 (Roll no. 46)."),
        introducedHouse("2026-01-20"),
      ];
      expect(stageOf("hr", back)).toMatchObject({ stage: "passed_both_differ", stageOn: "2026-03-27" });
      const agreed = [houseAnswers("2026-04-30", settled), ...back];
      expect(stageOf("hr", agreed)).toMatchObject({ stage: "passed_both", stageOn: "2026-04-30" });
      expect(stageOf("hr", [...becameLaw("2026-04-30"), ...presented("2026-04-30"), ...agreed])).toEqual({
        stage: "law",
        stageOn: "2026-04-30",
        lastFloorOn: "2026-04-30",
      });
    });

    it("follows H.Con.Res. 14, which never goes to the President: approved once the House agreed to the changes", () => {
      const changed = [
        senatePassed("2025-04-05", "Resolution agreed to in Senate with an amendment by Yea-Nay Vote. 51 - 48."),
        housePassed("2025-02-25", "On agreeing to the resolution, as amended Agreed to: 217 - 215 (Roll no. 50)."),
        introducedHouse("2025-02-18"),
      ];
      expect(stageOf("hconres", changed).stage).toBe("passed_both_differ");
      const agrees = "On motion that the House agree to the Senate amendment Agreed to: 216 - 214 (Roll no. 100).";
      const starPrint = "Star Print ordered on the reported concurrent resolution.";
      expect(
        stageOf("hconres", [
          line("2025-05-20", "Floor", undefined, starPrint),
          houseAnswers("2025-04-10", agrees),
          ...changed,
        ]),
      ).toEqual({ stage: "passed_both", stageOn: "2025-04-10", lastFloorOn: "2025-04-10" });
    });

    it("takes a bill sent to the President as one text, whatever its earlier lines say", () => {
      expect(stageOf("hr", [...presented("2026-04-12"), ...changedBySenate])).toEqual({
        stage: "passed_both",
        stageOn: "2026-04-12",
        lastFloorOn: "2026-04-02",
      });
    });

    it("takes the same conference report agreed to by both chambers as one text, and by one alone not", () => {
      const house = line("2026-06-01", "ResolvingDifferences", "22000", "Conference report agreed to in House.");
      const senate = line("2026-06-04", "ResolvingDifferences", "24000", "Conference report agreed to in Senate.");
      expect(stageOf("hr", [house, ...changedBySenate]).stage).toBe("passed_both_differ");
      expect(stageOf("hr", [senate, house, ...changedBySenate])).toMatchObject({
        stage: "passed_both",
        stageOn: "2026-06-04",
      });
    });

    it("knows the first chamber passed it when that vote is older than the stored actions", () => {
      expect(stageOf("hr", [senatePassed("2026-04-02", SENATE_UNCHANGED)]).stage).toBe("passed_both");
      expect(stageOf("s", [housePassed("2026-04-02", HOUSE_BY_VOICE)]).stage).toBe("passed_both");
    });
  });

  describe("the end of the road", () => {
    const bothPassed = [
      ...presented("2026-04-10"),
      senatePassed("2026-04-02", SENATE_UNCHANGED),
      housePassed("2026-03-10", HOUSE_BY_VOICE),
      introducedHouse("2026-02-10"),
    ];

    it("dates a law by the day it became law", () => {
      expect(stageOf("hr", [...becameLaw("2026-04-20"), ...bothPassed])).toEqual({
        stage: "law",
        stageOn: "2026-04-20",
        lastFloorOn: "2026-04-02",
      });
    });

    it("keeps a vetoed bill vetoed when the override fails (H.R. 131), though its status is Failed", () => {
      const actions = [
        line("2026-01-08", "Veto", "33000", "Failed of passage in House over veto by the Yeas and Nays."),
        vetoedLine("2025-12-29"),
        line("2025-12-18", "President", "28000", "Presented to President."),
        senatePassed("2025-12-16", "Passed Senate without amendment by Voice Vote."),
        housePassed("2025-07-21", HOUSE_BY_VOICE),
        introducedHouse("2025-01-03"),
      ];
      expect(deriveBillStatusFromActions(actions)).toBe("Failed");
      expect(stageOf("hr", actions)).toEqual({
        stage: "vetoed",
        stageOn: "2025-12-29",
        lastFloorOn: "2026-01-08",
      });
    });

    it("counts a bill passed over a veto as passed by both, then as law, and never as vetoed", () => {
      const vetoed = [vetoedLine("2026-04-20"), ...bothPassed];
      expect(stageOf("hr", vetoed)).toMatchObject({ stage: "vetoed", stageOn: "2026-04-20" });
      const overridden = [
        line("2026-05-02", "Veto", "34000", "Passed Senate over veto by Yea-Nay Vote. 98 - 1."),
        line("2026-05-01", "Veto", "32000", "Passed House over veto by the Yeas and Nays: 401 - 20."),
        ...vetoed,
      ];
      expect(stageOf("hr", overridden).stage).toBe("passed_both");
      expect(stageOf("hr", [...becameLaw("2026-05-02"), ...overridden]).stage).toBe("law");
    });

    it("dates a failed bill by its latest failed vote, even one a chamber had passed", () => {
      const failed = (day: string) =>
        line(day, "Floor", "18000", "Failed of passage/not agreed to in Senate: Failed of passage in Senate. 49 - 50.");
      const actions = [
        failed("2026-05-08"),
        failed("2026-05-01"),
        housePassed("2026-03-10", "On passage Passed by the Yeas and Nays."),
        introducedHouse("2026-02-10"),
      ];
      expect(stageOf("hjres", actions)).toEqual({
        stage: "failed",
        stageOn: "2026-05-08",
        lastFloorOn: "2026-05-08",
      });
      // Voted on again and passed: the failures no longer count.
      expect(stageOf("hjres", [senatePassed("2026-06-01", SENATE_UNCHANGED), ...actions])).toMatchObject({
        stage: "passed_both",
        stageOn: "2026-06-01",
      });
    });
  });

  describe("the row's own facts", () => {
    const passed = [housePassed("2026-03-10", HOUSE_BY_VOICE), introducedHouse("2026-02-10")];

    it("follows the row's status over the actions, so a stage never disagrees with the row it is on", () => {
      expect(stageOf("hr", passed, { billStatus: "Failed" })).toEqual({
        stage: "failed",
        lastFloorOn: "2026-03-10",
      });
      expect(stageOf("hr", passed, { billStatus: "Finalized" }).stage).toBe("law");
      expect(stageOf("hr", passed, { billStatus: "New" }).stage).toBe("passed_house");
    });

    it("works the outcome out from the actions for a status that names none", () => {
      const law = [...becameLaw("2026-04-20"), ...passed];
      expect(stageOf("hr", law, { billStatus: "Updated" }).stage).toBe("law");
      expect(
        billStageFacts({ billType: "hr", vetoed: false, passages: {}, introducedDate: null, actions: law }),
      ).toEqual({ stage: "law", stageOn: "2026-04-20", lastFloorOn: "2026-03-10" });
    });

    it("gives a stage, without days, to a bill with no actions, none dated, or an unreadable list", () => {
      const facts = { billType: "hr", billStatus: "New", vetoed: false, passages: {}, introducedDate: null };
      for (const actions of [undefined, null, [], "none", [null, 7, { type: "Floor" }]]) {
        expect(billStageFacts({ ...facts, actions })).toEqual({ stage: "committee" });
      }
      const undated = [line("", "Calendars", "H12410", "Placed on the Union Calendar, Calendar No. 27.")];
      expect(billStageFacts({ ...facts, actions: undated })).toEqual({ stage: "calendar" });
    });
  });
});

describe("isFloorStep", () => {
  it.each([
    line("2026-03-10", "Floor", "H30300", "Mr. Smith moved to suspend the rules and pass the bill."),
    line("2026-03-10", "Floor", "H8D000", "DEBATE - The House proceeded with forty minutes of debate on H.R. 1."),
    line(
      "2026-03-10",
      "ResolvingDifferences",
      "H40150",
      "Mr. Smith moved that the House agree to the Senate amendment.",
    ),
    line("2026-03-10", "Floor", "H1B000", "House agreed to Senate amendment with amendment pursuant to H. Res. 1689"),
    line("2026-03-10", "Floor", "9000", "Failed of passage/not agreed to in House."),
    line("2026-03-10", "Floor", undefined, "Measure laid before Senate by motion."),
    line("2026-03-10", "Floor", undefined, "Considered by Senate (Message from the House considered)."),
    line("2026-03-10", "Discharge", undefined, "Motion to discharge Senate Committee on Finance rejected. 47 - 53."),
    line(
      "2026-03-10",
      "Discharge",
      undefined,
      "Senate Committee on Foreign Relations discharged by Yea-Nay Vote. 50 - 47. Record Vote Number: 130.",
    ),
    line("2026-03-10", "Veto", "35000", "Failed of passage in Senate over veto by Yea-Nay Vote. 60 - 40."),
    line("2026-03-10", "Veto", undefined, "Veto Message considered in Senate."),
    line("2026-03-10", "Veto", undefined, "Passed Senate over veto by Yea-Nay Vote. 98 - 1. Record Vote Number: 300."),
  ])("counts a chamber taking the bill up: $text", (action) => {
    expect(isFloorStep(action)).toBe(true);
  });

  it.each([
    line("2026-03-10", "Floor", "H14000", "Received in the House."),
    line("2026-03-10", "Floor", "H15000", "Held at the desk."),
    line("2026-03-10", "Floor", "H1L210", "Rules Committee Resolution H. Res. 5 Reported to House."),
    line("2026-03-10", "Floor", "H1L220", "Rule H. Res. 5 passed House."),
    line("2026-03-10", "Floor", "H1B000", "Papers returned to Senate pursuant to H. Res. 212"),
    line("2026-03-10", "Floor", "E20000", "Presented to President."),
    line("2026-03-10", "Floor", undefined, "Message on Senate action sent to the House."),
    line("2026-03-10", "Floor", undefined, "Star Print ordered on the bill."),
    line("2026-03-10", "Floor", undefined, "Indefinitely postponed by Senate by Unanimous Consent."),
    line("2026-03-10", "Floor", undefined, "An errata sheet on written report No. 119-39 was printed."),
    line("2026-03-10", "Floor", undefined, "By Senator Smith from Committee on Finance filed written report."),
    line(
      "2026-03-10",
      "Floor",
      undefined,
      "Under authority of the order of the Senate of September 30, 2026, ordered read twice and referred to the " +
        "Committee on Armed Services.",
    ),
    line(
      "2026-03-10",
      "Floor",
      undefined,
      "Under authority of the order of the Senate of September 30, 2026, ordered referred to the Committee on Finance.",
    ),
    line("2026-03-10", "Discharge", undefined, "Senate Committee on Finance discharged by Unanimous Consent."),
    line("2026-03-10", "Discharge", undefined, "Senate Committee on Finance discharged, by petition."),
    line("2026-03-10", "Veto", undefined, "Veto message received in Senate. Ordered held at the desk."),
    line("2026-03-10", "Calendars", undefined, "Placed on Senate Legislative Calendar under General Orders."),
    line("2026-03-10", "Committee", "H15001", "Committee Consideration and Mark-up Session Held"),
    line("2026-03-10", "President", "28000", "Presented to President."),
  ])("leaves out paperwork: $text", (action) => {
    expect(isFloorStep(action)).toBe(false);
  });
});

describe("the shared stage table (contracts/tables/bill-stages.v1.json)", () => {
  it("is the file the app and the website read, with a group for every stage before and after a Congress ends", () => {
    const file = JSON.parse(readFileSync(join(__dirname, "../../../contracts/tables/bill-stages.v1.json"), "utf8"));
    expect(BILL_STAGE_TABLE_V1).toEqual(file);
    expect(BILL_STAGE_TABLE_V1.stages.map(({ stage }) => stage)).toEqual([...BILL_STAGE_VALUES_V1]);
  });

  it.each([
    ["law", "approved", "approved"],
    ["vetoed", "rejected", "rejected"],
    ["passed_both", "approved", "approved"],
    ["adopted", "approved", "approved"],
    ["passed_both_differ", "waiting", "ended"],
    ["passed_house", "passed_one", "passed_one"],
    ["passed_senate", "passed_one", "passed_one"],
    ["failed", "rejected", "rejected"],
    ["tabled", "rejected", "rejected"],
    ["calendar", "waiting", "ended"],
    ["reported", "in_committee", "ended"],
    ["committee", "in_committee", "ended"],
  ] as const)("puts %s in %s, and in %s once its Congress has ended", (stage: BillStageV1, group, endedGroup) => {
    expect(billStageGroup(stage, false)).toBe(group);
    expect(billStageGroup(stage, true)).toBe(endedGroup);
  });

  it("shows the five groups in order, and four once the Congress has ended", () => {
    expect(BILL_STAGE_TABLE_V1.groups.map(({ title }) => title)).toEqual([
      "In committee",
      "Waiting for a vote",
      "Passed one chamber",
      "Approved",
      "Rejected",
    ]);
    expect(BILL_STAGE_TABLE_V1.endedGroups.map(({ title }) => title)).toEqual([
      "Ended without passing",
      "Passed one chamber only",
      "Approved",
      "Rejected",
    ]);
  });
});
