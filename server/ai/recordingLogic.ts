/**
 * Pure logic for "Import recording": chunk planning, stitching chunk
 * transcripts back together (with speaker linking across chunks), transcript
 * formatting, and grouping/batching frames by chapter. Used by the browser and
 * by the Worker; no DOM or Worker APIs here so it is unit-testable in Node.
 */

export interface TranscriptWord {
  word: string;
  start: number; // seconds, absolute once stitched
  end: number;
  speaker: number;
  confidence?: number;
}

export interface ChunkPlanEntry {
  index: number;
  start: number; // seconds into the recording
  duration: number; // seconds, includes the overlap with the next chunk
}

/**
 * Splits a recording into chunks of `chunkSeconds`, each extended by
 * `overlapSeconds` into the next chunk so no word is lost at a boundary and
 * speakers can be linked across chunks. Covers the full duration.
 */
export const planAudioChunks = (
  totalSeconds: number,
  chunkSeconds: number,
  overlapSeconds: number,
): ChunkPlanEntry[] => {
  if (!(totalSeconds > 0)) {
    return [];
  }
  const step = Math.max(1, chunkSeconds);
  const plan: ChunkPlanEntry[] = [];
  for (let start = 0, index = 0; start < totalSeconds; start += step, index += 1) {
    const isLast = start + step >= totalSeconds;
    const duration = isLast ? totalSeconds - start : Math.min(step + overlapSeconds, totalSeconds - start);
    plan.push({ index, start, duration });
  }
  return plan;
};

const normalizeWord = (word: string): string => word.toLowerCase().replace(/[^a-z0-9']/g, "");

export interface ChunkTranscript {
  chunkStart: number; // seconds; word times in `words` are relative to this
  words: TranscriptWord[];
}

export interface StitchResult {
  words: TranscriptWord[];
  /** Global speaker ids, in order of first appearance. */
  speakers: number[];
  /** Chunk boundaries where no speaker could be linked by overlap (new labels were given). */
  unlinkedBoundaries: number[];
}

/**
 * Joins chunk transcripts into one timeline.
 * - Times are made absolute.
 * - In each overlap, words heard by both chunks are paired (same word, start
 *   within 0.6 s) and the pairs vote on which local speaker of the next chunk
 *   is which global speaker. Unpaired local speakers get new global ids.
 * - The overlap is cut at its midpoint: earlier chunk's words before it,
 *   the next chunk's words from it on, so nothing is doubled or lost.
 */
export const stitchChunkTranscripts = (chunks: ChunkTranscript[]): StitchResult => {
  const ordered = [...chunks].sort((a, b) => a.chunkStart - b.chunkStart);
  const result: TranscriptWord[] = [];
  const unlinkedBoundaries: number[] = [];
  let nextGlobalSpeaker = 0;
  let previous: TranscriptWord[] = []; // previous chunk, absolute times, global speakers

  for (let chunkIndex = 0; chunkIndex < ordered.length; chunkIndex += 1) {
    const chunk = ordered[chunkIndex];
    const absolute = chunk.words.map((word) => ({
      ...word,
      start: word.start + chunk.chunkStart,
      end: word.end + chunk.chunkStart,
    }));

    const mapping = new Map<number, number>();
    if (chunkIndex > 0 && previous.length > 0) {
      const overlapStart = chunk.chunkStart;
      const overlapEnd = previous[previous.length - 1].end;
      const prevInOverlap = previous.filter((word) => word.end > overlapStart);
      const votes = new Map<string, number>();
      for (const word of absolute) {
        if (word.start > overlapEnd + 0.5) {
          break;
        }
        const key = normalizeWord(word.word);
        if (!key) {
          continue;
        }
        const match = prevInOverlap.find(
          (candidate) => normalizeWord(candidate.word) === key && Math.abs(candidate.start - word.start) <= 0.6,
        );
        if (match) {
          const voteKey = `${word.speaker}->${match.speaker}`;
          votes.set(voteKey, (votes.get(voteKey) || 0) + 1);
        }
      }
      const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);
      const usedGlobal = new Set<number>();
      for (const [voteKey] of ranked) {
        const [local, global] = voteKey.split("->").map(Number);
        if (mapping.has(local) || usedGlobal.has(global)) {
          continue;
        }
        mapping.set(local, global);
        usedGlobal.add(global);
      }
      if (mapping.size === 0) {
        unlinkedBoundaries.push(chunkIndex);
      }
    }

    for (const word of absolute) {
      if (!mapping.has(word.speaker)) {
        mapping.set(word.speaker, chunkIndex === 0 ? word.speaker : nextGlobalSpeaker);
        if (chunkIndex > 0) {
          nextGlobalSpeaker += 1;
        }
      }
      if (chunkIndex === 0) {
        nextGlobalSpeaker = Math.max(nextGlobalSpeaker, word.speaker + 1);
      }
    }
    const mapped = absolute.map((word) => ({ ...word, speaker: mapping.get(word.speaker)! }));

    if (chunkIndex === 0 || result.length === 0) {
      result.push(...mapped);
    } else {
      const overlapStart = chunk.chunkStart;
      const overlapEnd = Math.max(overlapStart, result[result.length - 1].end);
      const cut = (overlapStart + overlapEnd) / 2;
      while (result.length > 0 && result[result.length - 1].start >= cut) {
        result.pop();
      }
      result.push(...mapped.filter((word) => word.start >= cut));
    }
    previous = mapped;
  }

  const speakers: number[] = [];
  for (const word of result) {
    if (!speakers.includes(word.speaker)) {
      speakers.push(word.speaker);
    }
  }
  return { words: result, speakers, unlinkedBoundaries };
};

export interface TranscriptTurn {
  speaker: number;
  start: number;
  end: number;
  text: string;
}

/** Groups consecutive words by speaker into turns (a long pause also starts a new turn). */
export const wordsToTurns = (words: TranscriptWord[], maxGapSeconds = 2.5): TranscriptTurn[] => {
  const turns: TranscriptTurn[] = [];
  for (const word of words) {
    const last = turns[turns.length - 1];
    if (last && last.speaker === word.speaker && word.start - last.end <= maxGapSeconds) {
      last.text += ` ${word.word}`;
      last.end = word.end;
    } else {
      turns.push({ speaker: word.speaker, start: word.start, end: word.end, text: word.word });
    }
  }
  return turns;
};

export const formatTimestamp = (seconds: number): string => {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

export const speakerLabel = (speaker: number, names: Record<number, string> = {}): string =>
  names[speaker]?.trim() || `Speaker ${speaker + 1}`;

/** "[mm:ss] Speaker 1: text" lines, optionally limited to a time range. */
export const formatTurns = (
  turns: TranscriptTurn[],
  names: Record<number, string> = {},
  range?: { start: number; end: number },
): string =>
  turns
    .filter((turn) => !range || (turn.end > range.start && turn.start < range.end))
    .map((turn) => `[${formatTimestamp(turn.start)}] ${speakerLabel(turn.speaker, names)}: ${turn.text}`)
    .join("\n");

export interface FrameRef {
  id: string;
  time: number; // seconds
  alsoShownAt?: number[];
  bytes?: number;
}

export interface ChapterRange {
  start: number;
  end: number;
}

/**
 * Assigns every frame to the chapter whose range contains its time. Frames
 * outside all ranges go to the nearest chapter, so none is ever dropped.
 */
export const assignFramesToChapters = <F extends FrameRef>(
  frames: F[],
  chapters: ChapterRange[],
): F[][] => {
  const groups: F[][] = chapters.map(() => []);
  if (chapters.length === 0) {
    return groups;
  }
  for (const frame of frames) {
    let best = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    chapters.forEach((chapter, index) => {
      const distance =
        frame.time < chapter.start ? chapter.start - frame.time : frame.time >= chapter.end ? frame.time - chapter.end + 1e-6 : 0;
      if (distance < bestDistance) {
        best = index;
        bestDistance = distance;
      }
    });
    groups[best].push(frame);
  }
  return groups;
};

/**
 * Splits frames into batches of at most `maxFrames` and `maxBytes` each.
 * Every frame ends up in exactly one batch; a single frame larger than
 * `maxBytes` still gets its own batch.
 */
export const batchFrames = <F extends FrameRef>(frames: F[], maxFrames: number, maxBytes: number): F[][] => {
  const batches: F[][] = [];
  let current: F[] = [];
  let currentBytes = 0;
  for (const frame of frames) {
    const size = frame.bytes || 0;
    if (current.length > 0 && (current.length >= maxFrames || currentBytes + size > maxBytes)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(frame);
    currentBytes += size;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
};

/**
 * Mean absolute difference (0-255) between two equal-size greyscale
 * thumbnails. Used for scene-change detection and near-duplicate merging.
 */
export const thumbnailDifference = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  const length = Math.min(a.length, b.length);
  if (length === 0) return 255;
  let total = 0;
  for (let index = 0; index < length; index += 1) {
    total += Math.abs(a[index] - b[index]);
  }
  return total / length;
};

/** Thumbnail difference above which the screen counts as changed. */
export const SCENE_CHANGE_THRESHOLD = 4;
/** Thumbnail difference below which two frames count as the same screen. */
export const DUPLICATE_THRESHOLD = 1.5;

export interface FrameSample {
  time: number;
  thumb: ArrayLike<number>;
}

export type FrameDecision =
  | { action: "keep" }
  | { action: "duplicate"; ofIndex: number }
  | { action: "skip" };

/**
 * Decides what to do with each sampled frame (one per second):
 * - the first sample is always kept;
 * - a sample is a candidate when it differs from the last kept frame by more
 *   than SCENE_CHANGE_THRESHOLD and has settled (differs little from the
 *   previous sample, so mid-animation frames are not captured);
 * - a candidate that matches any earlier kept frame is a duplicate (the slide
 *   was shown again) and is recorded as "also shown at" instead of kept.
 */
export class SceneChangeTracker {
  private kept: FrameSample[] = [];
  private lastKeptIndex = -1;
  private previous: FrameSample | null = null;

  decide(sample: FrameSample): FrameDecision {
    const previous = this.previous;
    this.previous = sample;
    if (this.kept.length === 0) {
      this.kept.push(sample);
      this.lastKeptIndex = 0;
      return { action: "keep" };
    }
    const last = this.kept[this.lastKeptIndex];
    if (thumbnailDifference(sample.thumb, last.thumb) <= SCENE_CHANGE_THRESHOLD) {
      return { action: "skip" };
    }
    if (previous && thumbnailDifference(sample.thumb, previous.thumb) > SCENE_CHANGE_THRESHOLD) {
      return { action: "skip" }; // still changing; wait for it to settle
    }
    for (let index = 0; index < this.kept.length; index += 1) {
      if (thumbnailDifference(sample.thumb, this.kept[index].thumb) < DUPLICATE_THRESHOLD) {
        this.lastKeptIndex = index;
        return { action: "duplicate", ofIndex: index };
      }
    }
    this.kept.push(sample);
    this.lastKeptIndex = this.kept.length - 1;
    return { action: "keep" };
  }
}

/** Visual tokens for an image on Claude 4.7+ (28x28 px patches), after its own resize rule. */
export const claudeImageTokens = (width: number, height: number): number => {
  const longEdgeLimit = 2576;
  const tokenLimit = 4784;
  let w = width;
  let h = height;
  const scale = Math.min(1, longEdgeLimit / Math.max(w, h));
  w = Math.round(w * scale);
  h = Math.round(h * scale);
  let tokens = Math.ceil(w / 28) * Math.ceil(h / 28);
  while (tokens > tokenLimit) {
    w = Math.round(w * 0.98);
    h = Math.round(h * 0.98);
    tokens = Math.ceil(w / 28) * Math.ceil(h / 28);
  }
  return tokens;
};
