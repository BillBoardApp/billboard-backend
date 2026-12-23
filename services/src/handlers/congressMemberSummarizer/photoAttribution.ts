/*
 * The credit congress.gov gives with a member's photo (depiction.attribution), as plain text. It is someone else's
 * words and can be HTML ('<a href="…">Courtesy U.S. Senate Historical Office</a>'), so no markup may be left in what
 * the server sends: tags are removed before and after the entities are decoded (an entity can spell a tag), and any
 * angle bracket still there, control character or text-direction character goes too.
 */

/** The contract's maxLength for photoAttribution, in characters (code points). */
const PHOTO_ATTRIBUTION_MAX_CHARS = 200;

// A comment or a tag; one that never closes runs to the end of the text.
const MARKUP_RE = /<!--[\s\S]*?(?:-->|$)|<[/!?a-z][^>]*(?:>|$)/gi;
const ENTITY_RE = /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));/gi;
const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["copy", "©"],
  ["mdash", "—"],
  ["ndash", "–"],
  ["ldquo", "“"],
  ["rdquo", "”"],
  ["lsquo", "‘"],
  ["rsquo", "’"],
]);

// A tag that starts a new line leaves a space; one inside a line leaves nothing, so "(<a …>Office</a>)" has no gap.
const LINE_TAG_RE = /^<\/?(?:br|p|div|li|tr|td|h[1-6])\b/i;

const removeMarkup = (value: string): string => value.replace(MARKUP_RE, (tag) => (LINE_TAG_RE.test(tag) ? " " : ""));

/** Each entity as its character; one that is not known, or names no character, stays as written. */
const decodeEntities = (value: string): string =>
  value.replace(ENTITY_RE, (match, hex?: string, decimal?: string, name?: string) => {
    if (name) return NAMED_ENTITIES.get(name.toLowerCase()) ?? match;
    const codePoint = hex ? Number.parseInt(hex, 16) : Number(decimal);
    return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
  });

/** At most PHOTO_ATTRIBUTION_MAX_CHARS, cut at a word with "…" when longer. */
const clip = (text: string): string => {
  const chars = [...text];
  if (chars.length <= PHOTO_ATTRIBUTION_MAX_CHARS) return text;
  const cut = chars.slice(0, PHOTO_ATTRIBUTION_MAX_CHARS - 1).join("");
  const lastSpace = cut.lastIndexOf(" ");
  const atWord = lastSpace > cut.length / 2 ? cut.slice(0, lastSpace) : cut;
  return `${atWord.replace(/[\s,;:.-]+$/, "")}…`;
};

/** The credit as one line of plain text, or null when there is none. */
export const plainPhotoAttribution = (attribution: unknown): string | null => {
  if (typeof attribution !== "string") return null;
  const text = removeMarkup(decodeEntities(removeMarkup(attribution)))
    .replace(/[\s<>]+/g, " ")
    .replace(/\p{C}/gu, "")
    .replace(/ {2,}/g, " ")
    .replace(/ ([.,;:)])/g, "$1")
    .trim();
  return text ? clip(text) : null;
};
