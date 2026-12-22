import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import { parseBillGuid } from "../../shared/billCompanions";
import { billIntroducedDate, latestManifestAction } from "../../shared/billManifestFacts";
import { chamberPassageDates, deriveBillVetoedFromActions } from "../../shared/billOutcomes";
import { billStageFacts } from "../../shared/billStages";

/**
 * The bill facts CreateBillsManifest adds to every row it writes from a processed bill with this guid, these actions,
 * this status and no introducedDate of its own (UX-29, UX-38, STAGE-VIEW), as row attributes: for tests that compare
 * whole rows. The rules themselves are tested in billManifestFacts.test.ts, billOutcomes.test.ts and
 * billStages.test.ts.
 */
export const manifestRowFacts = ({
  guid,
  actions,
  billStatus,
}: {
  guid?: unknown;
  actions?: unknown;
  billStatus?: string;
}): Record<string, AttributeValue> => {
  const introducedDate = billIntroducedDate(undefined, actions);
  const list = Array.isArray(actions) ? actions : undefined;
  const passages = chamberPassageDates(list);
  const { house, senate } = passages;
  const latest = latestManifestAction(actions);
  const { stage, stageOn, lastFloorOn } = billStageFacts({
    billType: parseBillGuid(guid)?.billType,
    billStatus,
    vetoed: deriveBillVetoedFromActions(list),
    passages,
    introducedDate,
    actions,
  });
  return {
    ...(introducedDate ? { introducedDate: { S: introducedDate } } : {}),
    ...(house ? { passedHouseOn: { S: house } } : {}),
    ...(senate ? { passedSenateOn: { S: senate } } : {}),
    ...(latest
      ? {
          latestAction: {
            M: { actionDate: { S: latest.actionDate }, ...(latest.text ? { text: { S: latest.text } } : {}) },
          },
        }
      : {}),
    stage: { S: stage },
    ...(stageOn ? { stageOn: { S: stageOn } } : {}),
    ...(lastFloorOn ? { lastFloorOn: { S: lastFloorOn } } : {}),
  };
};
