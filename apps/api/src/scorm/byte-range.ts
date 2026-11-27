export interface ByteRange {
  /** Inclusive offsets, already clamped to the file. */
  start: number;
  end: number;
}

/**
 * Parses an HTTP `Range` request header against a file of `size` bytes.
 *
 * - `null` — serve the whole file: no header, a unit other than `bytes`, several ranges, or syntax we
 *   can't read. RFC 9110 says a server may ignore a Range it doesn't understand, and a full 200
 *   response is always a correct answer to one.
 * - `"unsatisfiable"` — a well-formed range that lies wholly outside the file (answer 416).
 * - a `ByteRange` — answer 206 with exactly those bytes.
 *
 * Browsers depend on this for video: they ask for `bytes=0-` first, and for the end of the file to find
 * an mp4's index, and seeking is built on it; Safari will not play a video from a server that can't.
 */
export function parseByteRange(header: string | undefined, size: number): ByteRange | "unsatisfiable" | null {
  if (!header || size <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null; // a different unit, several ranges ("0-5,10-15"), or garbage
  const [, first, last] = match;
  if (first === "" && last === "") return null;

  if (first === "") {
    // "-N": the last N bytes
    const length = Number(last);
    if (length === 0) return "unsatisfiable";
    return { start: Math.max(size - length, 0), end: size - 1 };
  }

  const start = Number(first);
  if (start >= size) return "unsatisfiable";
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  if (end < start) return null; // "5-2" is invalid syntax, so it is ignored rather than rejected
  return { start, end };
}
