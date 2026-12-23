export const BILL_PRIORITY_TABLE_NAME = "BillPriority";
export const BILL_PRIORITY_TABLE_PARTITION_KEY = "guid";
export const BILL_PRIORITY_ACTIVE_INDEX_NAME = "PriorityStatusIndex";
export const BILL_PRIORITY_STATUS_ATTRIBUTE = "status";
export const BILL_PRIORITY_SORT_KEY_ATTRIBUTE = "prioritySortKey";
export const BILL_PRIORITY_ACTIVE_STATUS = "ACTIVE";

// LLM-11: room for one Bedrock call (aborted at BILL_PRIORITY_BEDROCK_CALL_TIMEOUT_MS) after the feed and
// manifest reads, plus throttle retries. Nothing waits on the run: it is scheduled, with no queue.
export const BILL_PRIORITY_RESOLVER_TIMEOUT_SECONDS = 120;
export const BILL_PRIORITY_BEDROCK_CALL_TIMEOUT_MS = 75000;
export const BILL_PRIORITY_RESOLVER_MEMORY_MB = 512;
export const BILL_PRIORITY_RESOLVER_SCHEDULE_EXPRESSION = "cron(0 6-23 ? * * *)";
export const BILL_PRIORITY_RESOLVER_SCHEDULE_TIMEZONE = "America/New_York";

// The window: the BillsManifest rows written in the last 7 days. It stays 7 because that is what the apps' windowed
// fetch delivers (GET /bills-manifest?updatedAfter, a week by default and never less); a pick whose row is older would
// not reach them.
export const BILL_PRIORITY_LOOKBACK_DAYS = 7;
// REL-51, the activity rule (services/src/handlers/billPriorityResolver/activity.ts; project decision 2026-11-12):
// inside the window a bill is a candidate only when a headline names it, when Congress acted on it in the last
// BILL_PRIORITY_ACTIVE_DAYS, or when it passed or became law with its latest action in the last
// BILL_PRIORITY_ENACTED_DAYS, judged by the row's dateBasis (latest action date), never by when Billboard last wrote
// the row. Of the 651 rows written 2026-10-29 to 11-12 with a dateBasis, 74 were written 1 to 4 days after their latest
// action and 9 after 6 to 10 days, so 10 covers the lag of congress.gov and the poller; the other 568 were re-dated 11
// days or more after it, 401 of them more than 60 days after. 60 keeps a law back in the news while it takes effect
// (H.R. 5334 on 2026-10-17, enacted 29 days before). The resolver's code defaults are the same.
export const BILL_PRIORITY_ACTIVE_DAYS = 10;
export const BILL_PRIORITY_ENACTED_DAYS = 60;
export const BILL_PRIORITY_MAX_CANDIDATE_BILLS = 50;
export const BILL_PRIORITY_MAX_HEADLINES = 30;
export const BILL_PRIORITY_MAX_PRIORITY_RESULTS = 8;
// On Haiku 5.5 thinking counts toward it, and its tokenizer counts about 30% more tokens for the same text.
export const BILL_PRIORITY_MAX_OUTPUT_TOKENS = 4096;
export const BILL_PRIORITY_HEADLINE_MAX_AGE_HOURS = 48;
export const BILL_PRIORITY_DEFAULT_DURATION_HOURS = 12;
export const BILL_PRIORITY_MIN_SCORE = 75;
export const BILL_PRIORITY_MIN_CONFIDENCE = 0.55;

// REL-51: the resolver reads the short and official titles of the week's bills from their raw bills (raw-bills/ in
// the bill store), at most this many a run, and starts no read after the budget (each read is also cut at 5 s), so the
// lookups leave the Bedrock call its 75 s inside the 120 s timeout. The window held 54 to 177 rows a run until
// 2026-11-10 and 484 on 11-12, once the poller's catch-up re-dated old bills, and a REL-56 backfill batch or the 120th
// Congress's first week can add thousands. So reads go in tiers: bills already in the news or named by number, then
// the bills the activity rule keeps (at most 63 a run in a replay of 2026-10-29 to 11-12), then the rest; past 200, a
// bill is matched by Billboard's headline only. Reads run this many at a time, a raw bill over 2 MB alone (the
// resolver's TITLE_LARGE_BODY_BYTES), so a week of defense and omnibus texts stays inside
// BILL_PRIORITY_RESOLVER_MEMORY_MB; lower it if a run's Max Memory Used nears that (docs/RUNBOOK.md 22.6).
export const BILL_PRIORITY_MAX_TITLE_LOOKUPS = 200;
export const BILL_PRIORITY_TITLE_LOOKUP_BUDGET_MS = 15000;
export const BILL_PRIORITY_TITLE_LOOKUP_CONCURRENCY = 6;

const buildGoogleNewsSearchFeed = (query: string): string =>
  `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;

// LLM-09 (a project decision of 2026-10-07): one generic search of general Congress coverage. The second feed, a hard-coded
// search for government funding, shutdown, debt ceiling and immigration, was an editorial choice of topics
// and is gone; the resolver's prompt and thresholds are unchanged.
export const BILL_PRIORITY_NEWS_FEED_QUERIES: readonly string[] = [
  '(site:apnews.com OR site:reuters.com OR site:npr.org) (Congress OR House OR Senate) bill',
];

export const BILL_PRIORITY_NEWS_FEED_URLS: readonly string[] = BILL_PRIORITY_NEWS_FEED_QUERIES.map(buildGoogleNewsSearchFeed);

// CON-15 (project decision of 2026-12-22): while this is "on", each run also reads the GDELT Project's public search and
// logs which bills it and the feed above each find (gdelt_comparison; counts and bill guids only). The picks stay on
// the feed. It ships off: check the query by hand first (services/README.md, "GDELT comparison"), then turn it on here.
export const BILL_PRIORITY_GDELT_COMPARISON: 'on' | 'off' = 'off';
// The feed's search in GDELT's operators: the same three outlets, by exact domain, and the same words.
export const BILL_PRIORITY_GDELT_QUERY =
  '(domainis:apnews.com OR domainis:reuters.com OR domainis:npr.org) (congress OR house OR senate) bill';
