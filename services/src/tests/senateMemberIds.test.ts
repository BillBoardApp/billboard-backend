import { readFileSync } from "node:fs";

import { GENERATED_FILE, renderGeneratedModule } from "../../scripts/updateSenateMemberIds";
import {
  canonicalSenateMemberId,
  isBioguideId,
  isListedSenator,
  senateBioguideIdOf,
  SENATE_MEMBER_IDS_AS_OF,
} from "../shared/senateMemberIds";
import { SENATE_MEMBER_IDS, SENATE_MEMBER_IDS_SOURCE } from "../shared/senateMemberIds.generated";

describe("the checked-in Senate member ID table", () => {
  const rows = Object.entries(SENATE_MEMBER_IDS);

  it("holds one valid Bioguide ID per Senate member ID, no ID twice, in the order of the numbers", () => {
    expect(rows.length).toBeGreaterThanOrEqual(329);
    for (const [senateId, bioguideId] of rows) {
      expect(senateId).toMatch(/^S\d{3,5}$/);
      expect(bioguideId).toMatch(/^[A-Z]\d{6}$/);
    }
    expect(new Set(rows.map(([, bioguideId]) => bioguideId)).size).toBe(rows.length);
    const numbers = rows.map(([senateId]) => Number(senateId.slice(1)));
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
  });

  it("is what its script writes, so nobody edited it by hand", () => {
    expect(readFileSync(GENERATED_FILE, "utf8")).toBe(
      renderGeneratedModule({ source: SENATE_MEMBER_IDS_SOURCE, ids: SENATE_MEMBER_IDS }),
    );
    expect(SENATE_MEMBER_IDS_AS_OF).toMatch(/^20\d{2}-\d{2}-\d{2}$/);
  });
});

describe("senateBioguideIdOf", () => {
  it("reads a Senate member ID from the table", () => {
    expect(senateBioguideIdOf("S428")).toBe("A000382");
    expect(senateBioguideIdOf(" s317 ")).toBe("B001261");
  });

  it("takes a Bioguide ID as it is, also one that starts with S", () => {
    expect(senateBioguideIdOf("S000148")).toBe("S000148");
    expect(senateBioguideIdOf("A000380")).toBe("A000380");
    expect(isBioguideId("S000148")).toBe(true);
    expect(isBioguideId("S428")).toBe(false);
  });

  it("gives null for an ID the table does not know, which canonicalSenateMemberId keeps", () => {
    for (const id of ["S9999", "constructor", "", null, undefined, 428]) expect(senateBioguideIdOf(id)).toBeNull();
    expect(canonicalSenateMemberId("S9999")).toBe("S9999");
    expect(canonicalSenateMemberId("S428")).toBe("A000382");
    expect(canonicalSenateMemberId(undefined)).toBe("");
  });
});

describe("isListedSenator", () => {
  it("knows the senators the table lists", () => {
    expect(isListedSenator("A000382")).toBe(true);
    expect(isListedSenator("Z000901")).toBe(false);
  });
});
