import type { BillStatusValue } from "./bill";

export const ACTIVE_PRIORITY_STATUS = "ACTIVE" as const;
export const INACTIVE_PRIORITY_STATUS = "INACTIVE" as const;

export type BillPriorityStatus = typeof ACTIVE_PRIORITY_STATUS | typeof INACTIVE_PRIORITY_STATUS;

export interface BillPriorityMetadata {
  isPriority: boolean;
  priorityRank?: number;
  priorityReason?: string;
  priorityExpiresAt?: string;
}

export interface BillPriorityRecord extends BillPriorityMetadata {
  guid: string;
  status: BillPriorityStatus;
  congress?: string;
  billType?: string;
  billNumber?: string;
  title?: string;
  billStatus?: BillStatusValue;
  updatedAt?: string;
  /**
   * REL-51 (the activity rule): Congress's latest action on the bill (YYYY-MM-DD) when the resolver picked it, so a
   * record whose bill has left the 7-day window is still judged by it. Never served: the API merges only isPriority,
   * priorityRank, priorityReason and priorityExpiresAt. A record written before the rule has none, and once its row has
   * left the window its bill counts as inactive (billPriorityResolver/activity.ts).
   */
  latestActionDate?: string;
  priorityScore?: number;
  priorityConfidence?: number;
  priorityUpdatedAt: string;
  prioritySortKey?: string;
  ttl?: number;
}
