/** Calls to the Worker's /api/recordings/* routes. Errors carry the server's message. */
import type { TranscribedWord, RecordingNotes, FrameDescriptions, ClaudeUsage } from "../server/ai/recordings";

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: { code?: string; message?: string };
}

const unwrap = async <T>(response: Response, what: string): Promise<T> => {
  const raw = await response.text();
  let envelope: Envelope<T> | null = null;
  try {
    envelope = JSON.parse(raw) as Envelope<T>;
  } catch {
    // fall through
  }
  if (!response.ok || !envelope?.ok || envelope.data === undefined) {
    const message = envelope?.error?.message
      || (response.status === 302 || response.redirected ? "Your sign-in expired; reload the page and sign in again." : "")
      || `${what} failed (HTTP ${response.status}).`;
    const code = envelope?.error?.code ? ` [${envelope.error.code}]` : "";
    throw new Error(`${what}: ${message}${code}`);
  }
  return envelope.data;
};

export interface TranscribeResponse {
  bytes: number;
  processingMs: number;
  words: TranscribedWord[];
}

export const transcribeChunk = async (audio: Blob, label: string): Promise<TranscribeResponse> => {
  const response = await fetch("/api/recordings/transcribe", {
    method: "POST",
    headers: { "Content-Type": audio.type || "audio/ogg" },
    body: audio,
  });
  return unwrap<TranscribeResponse>(response, `Transcribing ${label}`);
};

export interface NotesResponse {
  notes: RecordingNotes;
  usage: ClaudeUsage;
  truncated: boolean;
  model: string;
}

export const requestNotes = async (transcript: string, durationSeconds: number): Promise<NotesResponse> => {
  const response = await fetch("/api/recordings/notes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ transcript, durationSeconds }),
  });
  return unwrap<NotesResponse>(response, "Writing meeting notes");
};

export interface FramesResponse {
  descriptions: FrameDescriptions;
  usage: ClaudeUsage;
  truncated: boolean;
  missingFrameIds: string[];
  model: string;
}

export const describeFrames = async (payload: {
  chapterTitle: string;
  transcript: string;
  frames: Array<{ id: string; time: number; alsoShownAt: number[]; jpegBase64: string }>;
}, label: string): Promise<FramesResponse> => {
  const response = await fetch("/api/recordings/frames", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return unwrap<FramesResponse>(response, label);
};
