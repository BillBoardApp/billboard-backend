import { isNetworkError, isTimeoutError } from "../../shared/http";

// The GDELT Project's public news search, read beside today's feed to compare which bills each finds (CON-15; project
// decision of 2026-12-22). The picks stay on today's feed. What we read of GDELT's documentation and terms, with the
// links, is in services/README.md ("GDELT comparison").

/** The DOC 2.0 API. It takes no key. */
const GDELT_DOC_API_URL = "https://api.gdeltproject.org/api/v2/doc/doc";
/** GDELT's own default, and far more than the headlines a run keeps. */
const MAX_ARTICLES = 75;
/** The request and its body together. It runs beside the run's own work, which leaves it far more time. */
const TIMEOUT_MS = 8_000;
/** An article takes well under 1 KB. A longer answer is not a list of 75, and is let go unread. */
const MAX_BODY_BYTES = 256 * 1024;

/** What the comparison takes of an article. The address, the picture and the outlet's name are not read. */
export interface GdeltArticle {
  title: string;
  /** When GDELT saw it, as an ISO time; absent when the answer gives none in the form this reads (seenAtOf). */
  seenAt?: string;
}

/** Why there are no articles to compare. */
export type GdeltFailure = "timeout" | "network" | "too_large" | "not_json" | "error" | `http_${number}`;

export type GdeltAnswer = { ok: true; articles: GdeltArticle[] } | { ok: false; reason: GdeltFailure };

/** The search for `query` (GDELT's own operators) over the last `hours`, newest first. */
export const gdeltSearchUrl = (query: string, hours: number): string => {
  const params = new URLSearchParams({
    query,
    mode: "artlist",
    format: "json",
    timespan: `${hours}h`,
    maxrecords: String(MAX_ARTICLES),
    sort: "datedesc",
  });
  return `${GDELT_DOC_API_URL}?${params}`;
};

/** The body as text, or null once it passes MAX_BODY_BYTES: the rest is not read. */
const readCapped = async (response: Response): Promise<string | null> => {
  if (!response.body) return "";
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  // Leaving the loop cancels the stream, which closes the connection.
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
};

/** A seendate such as `20261222T143000Z` as an ISO time. */
const seenAtOf = (seendate: unknown): string | undefined => {
  const parts = typeof seendate === "string" ? /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(seendate) : null;
  if (!parts) return undefined;
  const [, year, month, day, hour, minute, second] = parts;
  const seenAt = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  return Number.isNaN(seenAt.getTime()) ? undefined : seenAt.toISOString();
};

/** The answer's articles that have a title, or null when it is not a JSON object. An empty object is an empty list. */
const parseArticles = (body: string): GdeltArticle[] | null => {
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch {
    // Such as a line of text in the list's place.
    return null;
  }
  if (typeof answer !== "object" || answer === null) return null;
  const { articles } = answer as { articles?: unknown };
  if (!Array.isArray(articles)) return [];
  return articles.flatMap((article: { title?: unknown; seendate?: unknown } | null) => {
    if (typeof article?.title !== "string") return [];
    // "H . R . 22" names its bill too. The spaces are joined first: a pattern that looks for a run of them before a
    // sign takes minutes over a title that is one long run.
    const title = article.title
      .replace(/\s+/g, " ")
      .replace(/ ([.,:;!?%)])/g, "$1")
      .trim();
    const seenAt = seenAtOf(article.seendate);
    return title ? [{ title, ...(seenAt ? { seenAt } : {}) }] : [];
  });
};

/**
 * Asks GDELT once for the articles of the last `hours` that `query` finds. Never throws and never tries again: whatever
 * goes wrong is a reason for the log, and the next hourly run asks anew.
 */
export const fetchGdeltArticles = async (query: string, hours: number): Promise<GdeltAnswer> => {
  try {
    const response = await fetch(gdeltSearchUrl(query, hours), {
      headers: { "user-agent": "BillBoardPriorityResolver/1.0", accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, reason: `http_${response.status}` };
    }
    const body = await readCapped(response);
    if (body === null) return { ok: false, reason: "too_large" };
    const articles = parseArticles(body);
    return articles ? { ok: true, articles } : { ok: false, reason: "not_json" };
  } catch (error) {
    return { ok: false, reason: isTimeoutError(error) ? "timeout" : isNetworkError(error) ? "network" : "error" };
  }
};

/** The bills one source's headlines find, each as its plain guid or its companion group's. */
export interface HeadlineFinds {
  /** Named by a headline, by number or by a short title. */
  named: ReadonlySet<string>;
  /** Not named, but a headline shares words with one of the bill's titles. */
  overlapping: ReadonlySet<string>;
}

/** The guids listed under each name, at most. The counts beside them are of all. */
const LISTED_GUIDS_MAX = 50;

const listed = <Name extends string>(name: Name, guids: Iterable<string>) => {
  const all = [...guids].sort();
  return { [name]: all.length, [`${name}Guids`]: all.slice(0, LISTED_GUIDS_MAX) } as Record<Name, number> &
    Record<`${Name}Guids`, string[]>;
};

/**
 * Which bills each source finds, and which of the run's picks GDELT finds too (by name or by words): counts and bill
 * guids only, never a headline or an outlet.
 */
export const compareFinds = (feed: HeadlineFinds, gdelt: HeadlineFinds, picks: Iterable<string>) => {
  const both = (one: ReadonlySet<string>, other: ReadonlySet<string>) => [...one].filter((guid) => other.has(guid));
  const only = (one: ReadonlySet<string>, other: ReadonlySet<string>) => [...one].filter((guid) => !other.has(guid));
  const picked = new Set(picks);
  const foundByGdelt = new Set([...gdelt.named, ...gdelt.overlapping]);
  return {
    ...listed("namedByBoth", both(feed.named, gdelt.named)),
    ...listed("namedByFeedOnly", only(feed.named, gdelt.named)),
    ...listed("namedByGdeltOnly", only(gdelt.named, feed.named)),
    overlapBoth: both(feed.overlapping, gdelt.overlapping).length,
    overlapFeedOnly: only(feed.overlapping, gdelt.overlapping).length,
    overlapGdeltOnly: only(gdelt.overlapping, feed.overlapping).length,
    ...listed("picksFoundByGdelt", both(picked, foundByGdelt)),
    ...listed("picksMissedByGdelt", only(picked, foundByGdelt)),
  };
};
