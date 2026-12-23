import { BILLS_MANIFEST_SNAPSHOT_KEY } from './user-api-service-constants';

/**
 * The public bill files (PublicBillsStack): the bill list for people without an account, read by the app's Browse and
 * by the website's Where bills stand page.
 */

/** Their web address, for both readers. The website's Content Security Policy (share-site.ts) and website/bills.js name
 * it too, so another deployment changes all three. */
export const PUBLIC_BILLS_DOMAIN_NAME = 'bills.billboard-project.com';

/** Whether the app offers its bills without an account: the index's browseEnabled, which Browse reads and the website's
 * page does not. 'true' only once the privacy policy says what Browse does. Rollback: 'false' and deploy; readers follow
 * within 35 minutes (the next run, then the index's 5 minutes in caches). */
export const PUBLIC_BILLS_BROWSE_ENABLED: 'true' | 'false' = 'false';

/** The private list the job reads, in the bucket UserAPIServiceStack owns, and the small file beside it with the time of
 * PublishBillsManifest's last good run. */
export const PUBLIC_BILLS_SOURCE_KEY = BILLS_MANIFEST_SNAPSHOT_KEY;
export const PUBLIC_BILLS_LAST_RUN_KEY = 'bills/manifest-v1.last-run.json';

/** The folder of the public files. A format that breaks readers goes in a new one, so the old files stay for them. */
export const PUBLIC_BILLS_PREFIX = 'v1/';
export const PUBLIC_BILLS_INDEX_PATH = `/${PUBLIC_BILLS_PREFIX}index.json`;

export const PUBLISH_PUBLIC_BILLS_SCHEDULE_EXPRESSION = 'rate(30 minutes)';
/** Delivery retries for the schedule stop before the next run is due. */
export const PUBLISH_PUBLIC_BILLS_SCHEDULE_MAX_EVENT_AGE_SECONDS = 25 * 60;
export const PUBLISH_PUBLIC_BILLS_SCHEDULE_MAX_RETRY_ATTEMPTS = 2;
/** The list of 20,627 bills saved on 2026-12-19 took about 380 MB; the 120th Congress adds as many again by 2029. */
export const PUBLISH_PUBLIC_BILLS_MEMORY_MB = 1024;
export const PUBLISH_PUBLIC_BILLS_TIMEOUT_SECONDS = 120;

/** Where the job writes LastCheckedAgeMinutes (embedded-metric log lines, so no PutMetricData grant). It must match
 * PUBLIC_BILLS_METRIC_NAMESPACE in services/src/handlers/publishPublicBills. */
export const PUBLIC_BILLS_METRIC_NAMESPACE = 'BillBoard/PublicBills';
/** Billboard-PublicBills-LastCheckedStale: the list was last checked longer ago than this. The list job runs every 10
 * minutes and this one every 30, so a healthy index is at most about 45 minutes old. */
export const PUBLIC_BILLS_LAST_CHECKED_MAX_AGE_MINUTES = 120;
