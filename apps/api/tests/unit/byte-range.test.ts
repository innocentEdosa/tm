import { describe, expect, it } from "vitest";
import { parseByteRange } from "../../src/scorm/byte-range";

describe("parseByteRange", () => {
  const size = 1000;

  it("serves the whole file when there is no usable Range", () => {
    expect(parseByteRange(undefined, size)).toBeNull();
    expect(parseByteRange("", size)).toBeNull();
    expect(parseByteRange("items=0-5", size)).toBeNull(); // a unit other than bytes
    expect(parseByteRange("bytes=0-5,10-15", size)).toBeNull(); // several ranges: ignored, full file is still correct
    expect(parseByteRange("bytes=abc", size)).toBeNull();
    expect(parseByteRange("bytes=-", size)).toBeNull();
    expect(parseByteRange("bytes=5-2", size)).toBeNull(); // backwards is invalid syntax, ignored
    expect(parseByteRange("bytes=0-5", 0)).toBeNull(); // nothing to range over
  });

  it("parses a closed range", () => {
    expect(parseByteRange("bytes=0-99", size)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange("bytes=500-500", size)).toEqual({ start: 500, end: 500 });
  });

  it("parses an open-ended range — the first thing a browser asks for when playing a video", () => {
    expect(parseByteRange("bytes=0-", size)).toEqual({ start: 0, end: 999 });
    expect(parseByteRange("bytes=900-", size)).toEqual({ start: 900, end: 999 });
  });

  it("parses a suffix range — how a browser reads the end of an mp4, where its index often is", () => {
    expect(parseByteRange("bytes=-100", size)).toEqual({ start: 900, end: 999 });
    expect(parseByteRange("bytes=-5000", size)).toEqual({ start: 0, end: 999 }); // longer than the file: the whole file
  });

  it("clamps an end past the file, and rejects a start past it", () => {
    expect(parseByteRange("bytes=990-5000", size)).toEqual({ start: 990, end: 999 });
    expect(parseByteRange("bytes=1000-", size)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=2000-3000", size)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=-0", size)).toBe("unsatisfiable");
  });
});
