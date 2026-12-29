/**
 * Turns an approved lesson script into narration chunks sized for a video model. Every video
 * model caps how long one clip can be (and long renders are slower to fail and costlier to
 * retry), so a lesson is voiced and rendered as several short segments that are merged afterwards.
 */

/** Spoken words per second used only to size chunks before any audio exists; real durations are
 * measured from the generated audio. */
const WORDS_PER_SECOND = 2.6;

/** Scripts arrive as the editor's rich text with `[pause]` markers and light markdown. A speech model
 * would read those out loud, so reduce the script to plain speakable prose. */
export function toSpokenText(script: string): string {
  return script
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\[\s*pause\s*\]/gi, "... ")
    .replace(/(\*\*|__|\*|_|`)/g, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

export function estimateSpeechSeconds(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return words / WORDS_PER_SECOND;
}

/** Sentence-aware split. A single sentence longer than a segment is split on commas, then on words,
 * so a segment never exceeds the limit. */
export function splitScriptIntoSegments(script: string, maxSegmentSeconds: number): string[] {
  const spoken = toSpokenText(script);
  if (!spoken) return [];
  const maxWords = Math.max(5, Math.floor(maxSegmentSeconds * WORDS_PER_SECOND));
  const sentences = spoken
    .split(/\n+/)
    .flatMap((para) => para.match(/[^.!?]+(?:[.!?]+["')\]]*|$)\s*/g) ?? [para])
    .map((s) => s.trim())
    .filter(Boolean);

  const pieces: string[] = [];
  for (const sentence of sentences) {
    if (wordCount(sentence) <= maxWords) {
      pieces.push(sentence);
      continue;
    }
    let current = "";
    for (const clause of sentence.split(/(?<=[,;:])\s+/)) {
      if (wordCount(clause) > maxWords) {
        if (current) pieces.push(current), (current = "");
        const words = clause.split(/\s+/);
        for (let i = 0; i < words.length; i += maxWords) pieces.push(words.slice(i, i + maxWords).join(" "));
      } else if (wordCount(`${current} ${clause}`) > maxWords) {
        pieces.push(current);
        current = clause;
      } else {
        current = current ? `${current} ${clause}` : clause;
      }
    }
    if (current) pieces.push(current);
  }

  const segments: string[] = [];
  let current = "";
  for (const piece of pieces) {
    if (current && wordCount(`${current} ${piece}`) > maxWords) {
      segments.push(current);
      current = piece;
    } else {
      current = current ? `${current} ${piece}` : piece;
    }
  }
  if (current) segments.push(current);
  return segments;
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}
