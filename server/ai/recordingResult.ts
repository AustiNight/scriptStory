/**
 * What an imported recording leaves behind (transcript + notes + per-frame
 * screen descriptions; never audio or images), and how it is turned into
 * backlog-analysis parts: one per chapter, each with that chapter's on-screen
 * content and transcript, so backlog items can cite what was shown.
 */
import type { RecordingNotes } from "./recordings.ts";
import { formatTimestamp, formatTurns, type TranscriptTurn } from "./recordingLogic.ts";

export interface FrameNote {
  id: string;
  time: number;
  alsoShownAt: number[];
  description: string;
  visibleText: string;
  chapterIndex: number;
}

export interface RecordingCostReport {
  audioMinutes: number;
  transcriptionUsd: number;
  notesUsage: { input_tokens: number; output_tokens: number };
  framesUsage: { input_tokens: number; output_tokens: number };
  notesUsd: number;
  framesUsd: number;
  totalUsd: number;
}

export interface RecordingResult {
  fileName: string;
  durationSeconds: number;
  turns: TranscriptTurn[];
  speakerNames: Record<number, string>;
  notes: RecordingNotes;
  frameNotes: FrameNote[];
  chapterScreenNotes: string[];
  framesCaptured: number;
  warnings: string[];
  cost: RecordingCostReport;
}

const range = (chapter: { start_seconds: number; end_seconds: number }) =>
  `${formatTimestamp(chapter.start_seconds)}-${formatTimestamp(chapter.end_seconds)}`;

export const formatFrameNote = (frame: FrameNote): string => {
  const also = frame.alsoShownAt.length > 0 ? ` (shown again at ${frame.alsoShownAt.map(formatTimestamp).join(", ")})` : "";
  const text = frame.visibleText.trim() ? ` Visible text: ${frame.visibleText.trim()}` : "";
  return `- [${formatTimestamp(frame.time)}]${also} ${frame.description.trim()}${text}`;
};

/** Full plain-text transcript with speaker names, for the meeting log. */
export const recordingTranscriptText = (result: RecordingResult): string =>
  formatTurns(result.turns, result.speakerNames);

/**
 * One analysis part per chapter. Turns are assigned to the chapter their start
 * falls in (turns before the first chapter go to it, after the last go to the
 * last), so every word of the transcript is in exactly one part.
 */
export const buildBacklogParts = (result: RecordingResult): string[] => {
  const chapters = result.notes.chapters.length > 0
    ? result.notes.chapters
    : [{ title: "Meeting", start_seconds: 0, end_seconds: result.durationSeconds, summary: result.notes.summary }];
  const turnsByChapter: TranscriptTurn[][] = chapters.map(() => []);
  for (const turn of result.turns) {
    let index = chapters.findIndex((chapter, i) => turn.start < chapter.end_seconds || i === chapters.length - 1);
    if (index < 0) index = chapters.length - 1;
    turnsByChapter[index].push(turn);
  }
  const parts = chapters.map((chapter, index) => {
    const lines = [
      `RECORDING: ${result.fileName} - chapter ${index + 1} of ${chapters.length}: ${chapter.title} [${range(chapter)}]`,
      `Chapter summary: ${chapter.summary}`,
    ];
    const frames = result.frameNotes.filter((frame) => frame.chapterIndex === index);
    if (frames.length > 0) {
      lines.push(
        "ON-SCREEN CONTENT (screen share captured during this chapter; cite these details in work items where relevant):",
        ...frames.map(formatFrameNote),
      );
      const screenNotes = result.chapterScreenNotes[index];
      if (screenNotes?.trim()) lines.push(`Screen notes: ${screenNotes.trim()}`);
    }
    lines.push("TRANSCRIPT:", formatTurns(turnsByChapter[index], result.speakerNames));
    return lines.join("\n");
  });
  const { decisions, action_items: actions, open_questions: questions } = result.notes;
  if (decisions.length + actions.length + questions.length > 0) {
    parts.push(
      [
        `RECORDING: ${result.fileName} - decisions, action items and open questions from the whole meeting`,
        ...decisions.map((d) => `Decision [${formatTimestamp(d.timestamp_seconds)}]: ${d.text}`),
        ...actions.map((a) => `Action item [${formatTimestamp(a.timestamp_seconds)}]: ${a.owner}: ${a.task}${a.due ? ` (due ${a.due})` : ""}`),
        ...questions.map((q) => `Open question [${formatTimestamp(q.timestamp_seconds)}]: ${q.text}`),
      ].join("\n"),
    );
  }
  return parts;
};
