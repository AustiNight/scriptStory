/**
 * Splits a transcript into analysis segments without dropping any text.
 *
 * Long meetings are analysed one segment at a time so each model call has
 * plenty of output room. Splits prefer line boundaries, then sentence
 * boundaries, then whitespace; a hard character split is the last resort.
 * Joining the returned segments with "\n" reproduces every non-blank line.
 */

export const DEFAULT_SEGMENT_MAX_CHARS = 12_000;
export const MIN_SPLIT_SEGMENT_CHARS = 1_200;

const splitLongLine = (line: string, maxChars: number): string[] => {
  if (line.length <= maxChars) {
    return [line];
  }

  const parts: string[] = [];
  let rest = line;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    let cut = Math.max(
      window.lastIndexOf(". "),
      window.lastIndexOf("? "),
      window.lastIndexOf("! "),
    );
    if (cut < maxChars * 0.4) {
      cut = window.lastIndexOf(" ");
    }
    if (cut < maxChars * 0.4) {
      cut = maxChars - 1;
    }
    parts.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1);
  }
  if (rest.trim()) {
    parts.push(rest.trim());
  }
  return parts.filter(Boolean);
};

export const splitTranscriptIntoSegments = (
  transcript: string,
  maxChars: number = DEFAULT_SEGMENT_MAX_CHARS,
): string[] => {
  const limit = Math.max(200, Math.floor(maxChars));
  const text = transcript.replace(/\r\n/g, "\n").trim();
  if (!text) {
    return [];
  }
  if (text.length <= limit) {
    return [text];
  }

  const pieces = text
    .split("\n")
    .flatMap((line) => splitLongLine(line, limit))
    .filter((line) => line.trim().length > 0);

  const segments: string[] = [];
  let current = "";
  for (const piece of pieces) {
    const candidate = current ? `${current}\n${piece}` : piece;
    if (candidate.length > limit && current) {
      segments.push(current);
      current = piece;
    } else {
      current = candidate;
    }
  }
  if (current) {
    segments.push(current);
  }
  return segments;
};

/** Splits one segment into two roughly equal halves on a line/sentence boundary. */
export const splitSegmentInHalf = (segment: string): [string, string] | null => {
  if (segment.length < MIN_SPLIT_SEGMENT_CHARS) {
    return null;
  }
  const halves = splitTranscriptIntoSegments(segment, Math.ceil(segment.length / 2) + 1);
  if (halves.length < 2) {
    return null;
  }
  const [first, ...rest] = halves;
  return [first, rest.join("\n")];
};

export const normalizeTitleForDedup = (title: unknown): string =>
  typeof title === "string"
    ? title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
    : "";

export const buildWorkItemDedupKey = (type: unknown, title: unknown): string =>
  `${typeof type === "string" ? type.trim().toUpperCase() : ""}|${normalizeTitleForDedup(title)}`;
