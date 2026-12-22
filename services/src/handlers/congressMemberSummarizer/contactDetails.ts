/*
 * How to reach a member's office: the website and the phone number congress.gov lists (officialWebsiteUrl and
 * addressInformation.phoneNumber). They are there for an app to open the one and call the other, so a value that is not
 * plainly an official address or a US phone number is left out rather than passed on.
 */

// house.gov or senate.gov itself, or a host under one of them.
const OFFICIAL_HOST_RE = /^(?:[a-z0-9-]+\.)*(?:house|senate)\.gov$/;
// Ten digits as people write them, with or without the country code 1. Neither the area code nor the next three digits
// can start with 0 or 1.
const US_PHONE_RE = /^(?:\+?1[ .-]?)?\(?([2-9]\d{2})\)?[ .-]?([2-9]\d{2})[ .-]?(\d{4})$/;

/** The address as an https link, or null when it is not on an official host. */
export const officialWebsite = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!OFFICIAL_HOST_RE.test(url.hostname) || url.port || url.username || url.password) return null;
  // An address still listed as http is sent as https, so an app need open nothing else.
  url.protocol = "https:";
  return url.href;
};

/** The number as 202-225-0001, or null when it is not one US phone number. */
export const usPhoneNumber = (value: unknown): string | null => {
  const match = typeof value === "string" ? US_PHONE_RE.exec(value.trim()) : null;
  return match ? match.slice(1).join("-") : null;
};
