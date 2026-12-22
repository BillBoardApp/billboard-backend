/**
 * The largest raw bill body (raw-bills/<guid>.json) a function reads whole for a few of its fields. A raw bill holds the
 * bill's full text (billXML) and member votes, so reading one costs several times its size in memory while it is parsed
 * (the bytes, the string, the parsed copy): about 270 MB for a body near this limit whose text is not all Latin-1. Most
 * are under 200 KB; a defense authorization or an omnibus runs to megabytes. Read large ones one at a time.
 */
export const RAW_BILL_MAX_BODY_BYTES = 40 * 1024 * 1024;

/**
 * Lets a stream go without reading it; an unread body would hold its connection. An S3 client that checks the answer's
 * checksum, as the SDK does by default, hands over a copy of the stream, and letting that go leaves the connection open.
 */
export const discardBody = (body: unknown): void => {
  (body as { destroy?: () => void } | undefined)?.destroy?.();
};
