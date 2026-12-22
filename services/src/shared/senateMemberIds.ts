import { SENATE_MEMBER_IDS, SENATE_MEMBER_IDS_SOURCE } from "./senateMemberIds.generated";

/**
 * Who cast a Senate vote. The Senate's roll calls name each voter by a member ID of its own (lis_member_id, "S428"),
 * not by Bioguide ID. That ID belongs to one person for good: a successor gets another one, even with the same surname
 * and state, and a senator who comes back gets the old one again. So a vote is credited by that ID, through the
 * checked-in table (npm run update:senate-member-ids), and never by the name of whoever holds the seat today.
 *
 * The table holds every senator who served since January 1989, where the Senate's numbers start, up to its as-of date.
 * That it is complete is what makes a missing ID mean something: only a senator who first took a seat after that date
 * is not in it (enrichOfficialVotes, newSenatorByName).
 */
const bioguideIdBySenateMemberId: ReadonlyMap<string, string> = new Map(Object.entries(SENATE_MEMBER_IDS));
const listedBioguideIds: ReadonlySet<string> = new Set(bioguideIdBySenateMemberId.values());

/** The day (YYYY-MM-DD) up to which the table knows every senator. */
export const SENATE_MEMBER_IDS_AS_OF: string = SENATE_MEMBER_IDS_SOURCE.asOf;

const BIOGUIDE_ID = /^[A-Z]\d{6}$/;

/** Whether a value has the shape of a Bioguide ID. Those can start with S too (S000148), so test this first. */
export const isBioguideId = (value: string): boolean => BIOGUIDE_ID.test(value);

const normalizedId = (id: unknown): string => (typeof id === "string" ? id.trim().toUpperCase() : "");

/** The Bioguide ID a Senate vote's member ID stands for: itself, the table's, or null when the table has none. */
export const senateBioguideIdOf = (id: unknown): string | null => {
  const value = normalizedId(id);
  return isBioguideId(value) ? value : (bioguideIdBySenateMemberId.get(value) ?? null);
};

/** As senateBioguideIdOf, but a member ID the table does not know stays as it is. */
export const canonicalSenateMemberId = (id: unknown): string => senateBioguideIdOf(id) ?? normalizedId(id);

/** Whether the table lists this senator, so their votes always come with an ID it knows. */
export const isListedSenator = (bioguideId: string): boolean => listedBioguideIds.has(bioguideId);
