/**
 * Worker handlers for "Import recording".
 *
 * Nothing here stores audio, frames or transcripts: each request is processed
 * in memory and the result is returned to the browser (owner decision
 * 2026-12-08: uploaded recordings are not kept).
 *
 * - POST /api/recordings/transcribe  raw audio body -> Workers AI Nova-3 words with speakers
 * - POST /api/recordings/notes       transcript -> Claude Opus 5.5 structured notes
 * - POST /api/recordings/frames      frames + chapter transcript -> per-frame screen descriptions
 */
import { HttpError } from "../http/errors.ts";

export const NOVA3_MODEL = "@cf/deepgram/nova-3";
export const NOTES_MODEL = "claude-opus-5-5";

/** Chunk length the browser uses when splitting audio; see docs/plans/2026-12-08-import-recording.md (phase 0). */
export const NOVA3_CHUNK_SECONDS = 900;
export const NOVA3_CHUNK_OVERLAP_SECONDS = 15;

export interface AiBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

// ---------------------------------------------------------------- transcription

export interface TranscribedWord {
  word: string;
  start: number;
  end: number;
  speaker: number;
  confidence?: number;
}

export const extractNovaWords = (output: unknown): { words: TranscribedWord[]; duration: number | null } => {
  const record = asRecord(output);
  const results = asRecord(record?.results) || asRecord(asRecord(record?.result)?.results);
  const channels = Array.isArray(results?.channels) ? results!.channels : [];
  const alternative = asRecord(asRecord(channels[0])?.alternatives && (asRecord(channels[0])!.alternatives as unknown[])[0]);
  const rawWords = Array.isArray(alternative?.words) ? (alternative!.words as unknown[]) : [];
  const words: TranscribedWord[] = [];
  for (const raw of rawWords) {
    const word = asRecord(raw);
    if (!word) continue;
    const text =
      (typeof word.punctuated_word === "string" && word.punctuated_word) ||
      (typeof word.word === "string" && word.word) ||
      "";
    if (!text) continue;
    words.push({
      word: text,
      start: Number(word.start) || 0,
      end: Number(word.end) || 0,
      speaker: Number.isFinite(Number(word.speaker)) ? Number(word.speaker) : 0,
      ...(typeof word.confidence === "number" ? { confidence: word.confidence } : {}),
    });
  }
  const metadata = asRecord(record?.metadata);
  const duration = typeof metadata?.duration === "number" ? metadata.duration : null;
  return { words, duration };
};

export const handleTranscribe = async (request: Request, ai: AiBinding | undefined): Promise<Record<string, unknown>> => {
  if (!ai) {
    throw new HttpError(503, "AI_BINDING_MISSING", "Workers AI binding (AI) is not configured on this Worker.");
  }
  const contentType = (request.headers.get("content-type") || "").split(";")[0].trim();
  if (!contentType.startsWith("audio/") && !contentType.startsWith("video/") && contentType !== "application/octet-stream") {
    throw new HttpError(400, "INVALID_AUDIO", "Send the audio chunk as the request body with an audio/* content type.");
  }
  const url = new URL(request.url);
  const language = url.searchParams.get("language") || "en";
  const audio = await request.arrayBuffer();
  if (audio.byteLength === 0) {
    throw new HttpError(400, "EMPTY_AUDIO", "The audio chunk was empty.");
  }
  const startedAt = Date.now();
  let output: unknown;
  try {
    output = await ai.run(NOVA3_MODEL, {
      // The binding expects a ReadableStream body.
      audio: { body: new Response(audio).body, contentType },
      diarize: true,
      punctuate: true,
      smart_format: true,
      utterances: true,
      language,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new HttpError(502, "TRANSCRIPTION_FAILED", `Workers AI (Nova-3) failed: ${message}`, {
      bytes: audio.byteLength,
    });
  }
  const { words, duration } = extractNovaWords(output);
  return {
    model: NOVA3_MODEL,
    bytes: audio.byteLength,
    durationSeconds: duration,
    processingMs: Date.now() - startedAt,
    words,
  };
};

// ---------------------------------------------------------------- Claude (structured JSON)

export interface ClaudeUsage {
  input_tokens: number;
  output_tokens: number;
}

export interface ClaudeJsonResult<T> {
  data: T;
  usage: ClaudeUsage;
  stopReason: string;
  truncated: boolean;
  model: string;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

/**
 * Streams one Claude request that must answer with JSON matching `schema`
 * (structured outputs). Reports usage, and whether the reply was cut off at
 * max_tokens, instead of hiding it.
 */
export const callClaudeJson = async <T>(options: {
  apiKey: string;
  system: string;
  content: ContentBlock[];
  schema: Record<string, unknown>;
  maxTokens?: number;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}): Promise<ClaudeJsonResult<T>> => {
  if (!options.apiKey) {
    throw new HttpError(503, "ANTHROPIC_KEY_MISSING", "ANTHROPIC_API_KEY is not configured on this Worker.");
  }
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 900_000);
  try {
    const response = await fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": options.apiKey,
        "anthropic-version": "2023-06-01",
        // Server-side refusal fallback (routes a refused request to a fallback model).
        "anthropic-beta": "server-side-fallback-2026-07-01",
      },
      body: JSON.stringify({
        model: NOTES_MODEL,
        max_tokens: options.maxTokens ?? 64_000,
        stream: true,
        system: options.system,
        messages: [{ role: "user", content: options.content }],
        output_config: {
          effort: options.effort ?? "high",
          format: { type: "json_schema", schema: options.schema },
        },
        fallbacks: "default",
      }),
    });
    if (!response.ok || !response.body) {
      let message = `Anthropic request failed with status ${response.status}.`;
      try {
        const body = (await response.json()) as Record<string, unknown>;
        const err = asRecord(body.error);
        if (err && typeof err.message === "string") message = err.message;
      } catch {
        // keep default message
      }
      const code = response.status === 401 ? "ANTHROPIC_KEY_INVALID" : "ANTHROPIC_ERROR";
      throw new HttpError(response.status === 401 ? 503 : 502, code, `Claude (${NOTES_MODEL}): ${message}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    let stopReason = "";
    let model = NOTES_MODEL;
    let refusalCategory: string | null = null;
    const usage: ClaudeUsage = { input_tokens: 0, output_tokens: 0 };
    const handleEvent = (event: Record<string, unknown>) => {
      const type = event.type;
      if (type === "message_start") {
        const message = asRecord(event.message);
        if (typeof message?.model === "string") model = message.model;
        const u = asRecord(message?.usage);
        usage.input_tokens += Number(u?.input_tokens || 0) + Number(u?.cache_read_input_tokens || 0) + Number(u?.cache_creation_input_tokens || 0);
        usage.output_tokens += Number(u?.output_tokens || 0);
      } else if (type === "content_block_delta") {
        const delta = asRecord(event.delta);
        if (delta?.type === "text_delta" && typeof delta.text === "string") text += delta.text;
      } else if (type === "message_delta") {
        const delta = asRecord(event.delta);
        if (typeof delta?.stop_reason === "string") stopReason = delta.stop_reason;
        const details = asRecord(delta?.stop_details);
        if (details && typeof details.category === "string") refusalCategory = details.category;
        const u = asRecord(event.usage);
        if (u && typeof u.output_tokens === "number") usage.output_tokens = u.output_tokens;
      } else if (type === "error") {
        const err = asRecord(event.error);
        throw new HttpError(502, "ANTHROPIC_STREAM_ERROR", `Claude stream error: ${String(err?.message || "unknown")}`);
      }
    };
    while (true) {
      const { done, value } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data && data !== "[DONE]") {
          try {
            handleEvent(JSON.parse(data) as Record<string, unknown>);
          } catch (error) {
            if (error instanceof HttpError) throw error;
          }
        }
        boundary = buffer.indexOf("\n\n");
      }
      if (done) break;
    }

    if (stopReason === "refusal") {
      throw new HttpError(
        422,
        "CLAUDE_REFUSED",
        `Claude declined this request${refusalCategory ? ` (category: ${refusalCategory})` : ""}.`,
      );
    }
    const truncated = stopReason === "max_tokens";
    let data: T;
    try {
      data = JSON.parse(text) as T;
    } catch {
      throw new HttpError(
        502,
        truncated ? "CLAUDE_OUTPUT_TRUNCATED" : "CLAUDE_INVALID_JSON",
        truncated
          ? `Claude's reply hit the ${options.maxTokens ?? 64_000}-token output limit before finishing; the result is incomplete.`
          : "Claude returned JSON that could not be parsed.",
        { stopReason, outputTokens: usage.output_tokens },
      );
    }
    return { data, usage, stopReason, truncated, model };
  } finally {
    clearTimeout(timeout);
  }
};

// ---------------------------------------------------------------- notes

const str = { type: "string" } as const;
const num = { type: "number" } as const;
const obj = (properties: Record<string, unknown>) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});
const arr = (items: unknown) => ({ type: "array", items });

export const NOTES_SCHEMA = obj({
  summary: str,
  chapters: arr(obj({ title: str, start_seconds: num, end_seconds: num, summary: str })),
  decisions: arr(obj({ text: str, timestamp_seconds: num })),
  action_items: arr(obj({ owner: str, task: str, due: str, timestamp_seconds: num })),
  open_questions: arr(obj({ text: str, timestamp_seconds: num })),
});

export interface RecordingNotes {
  summary: string;
  chapters: Array<{ title: string; start_seconds: number; end_seconds: number; summary: string }>;
  decisions: Array<{ text: string; timestamp_seconds: number }>;
  action_items: Array<{ owner: string; task: string; due: string; timestamp_seconds: number }>;
  open_questions: Array<{ text: string; timestamp_seconds: number }>;
}

const NOTES_SYSTEM = `You turn a speaker-labelled meeting transcript into structured meeting notes.
Lines look like "[mm:ss] Speaker name: text". Times are seconds from the start of the recording.
- chapters: split the whole meeting into topical chapters in time order that together cover it from start to end; each has a short title, start_seconds, end_seconds and a 1-2 sentence summary.
- summary: 3-6 sentences on what the meeting covered and concluded.
- decisions, action_items (owner as named in the transcript or "Unassigned"; due as said, or ""), open_questions: each with the timestamp where it was said.
Use only what is in the transcript. Do not guess who a speaker is beyond the labels given.`;

export const handleNotes = async (
  body: unknown,
  apiKey: string,
  fetchImpl?: FetchLike,
): Promise<Record<string, unknown>> => {
  const record = asRecord(body) || {};
  const transcript = typeof record.transcript === "string" ? record.transcript.trim() : "";
  const durationSeconds = Number(record.durationSeconds) || 0;
  if (!transcript) {
    throw new HttpError(400, "INVALID_REQUEST", 'Field "transcript" is required.');
  }
  const result = await callClaudeJson<RecordingNotes>({
    apiKey,
    fetchImpl,
    system: NOTES_SYSTEM,
    schema: NOTES_SCHEMA,
    content: [
      {
        type: "text",
        text: `Recording length: ${Math.round(durationSeconds)} seconds.\n\nTRANSCRIPT:\n${transcript}`,
      },
    ],
  });
  return { notes: result.data, usage: result.usage, truncated: result.truncated, model: result.model };
};

// ---------------------------------------------------------------- frames

export const FRAMES_SCHEMA = obj({
  frames: arr(obj({ frame_id: str, description: str, visible_text: str })),
  chapter_screen_notes: str,
});

export interface FrameDescriptions {
  frames: Array<{ frame_id: string; description: string; visible_text: string }>;
  chapter_screen_notes: string;
}

const FRAMES_SYSTEM = `You are given still frames captured from a meeting recording's screen share, each with an id and timestamp, plus the transcript of that part of the meeting.
For every frame, describe what is on screen so a product team can write backlog items from it:
- description: 1-3 sentences: which screen/page/slide it is and what it shows (UI elements, charts, diagrams, tables), and how it relates to what is being said.
- visible_text: the important readable text verbatim: screen and section names, button labels, error messages and codes, field labels and values, numbers, table rows. Separate items with " | ".
- chapter_screen_notes: a short paragraph tying the frames to the discussion.
Describe screen content only. Do not identify, name or describe real people or faces; if a person appears, say only "a person on camera".
Return one entry per frame id you were given, in the same order.`;

const MAX_FRAMES_PER_CALL = 20;

export const handleFrames = async (
  body: unknown,
  apiKey: string,
  fetchImpl?: FetchLike,
): Promise<Record<string, unknown>> => {
  const record = asRecord(body) || {};
  const frames = Array.isArray(record.frames) ? (record.frames as unknown[]) : [];
  const transcript = typeof record.transcript === "string" ? record.transcript : "";
  const chapterTitle = typeof record.chapterTitle === "string" ? record.chapterTitle : "";
  if (frames.length === 0) {
    throw new HttpError(400, "INVALID_REQUEST", 'Field "frames" must contain at least one frame.');
  }
  if (frames.length > MAX_FRAMES_PER_CALL) {
    throw new HttpError(400, "TOO_MANY_FRAMES", `Send at most ${MAX_FRAMES_PER_CALL} frames per call; the browser batches the rest.`);
  }
  const content: ContentBlock[] = [
    {
      type: "text",
      text: `Chapter: ${chapterTitle || "(untitled)"}\n\nTRANSCRIPT FOR THIS PART:\n${transcript || "(no speech)"}\n\nFRAMES:`,
    },
  ];
  const ids: string[] = [];
  for (const raw of frames) {
    const frame = asRecord(raw);
    const id = typeof frame?.id === "string" ? frame.id : "";
    const data = typeof frame?.jpegBase64 === "string" ? frame.jpegBase64 : "";
    if (!id || !data) {
      throw new HttpError(400, "INVALID_FRAME", "Each frame needs an id and jpegBase64.");
    }
    ids.push(id);
    const also = Array.isArray(frame!.alsoShownAt) && frame!.alsoShownAt.length > 0
      ? ` (also shown at ${(frame!.alsoShownAt as number[]).map((t) => `${Math.round(t)}s`).join(", ")})`
      : "";
    content.push({ type: "text", text: `Frame ${id} at ${Math.round(Number(frame!.time) || 0)}s${also}:` });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } });
  }
  const result = await callClaudeJson<FrameDescriptions>({
    apiKey,
    fetchImpl,
    system: FRAMES_SYSTEM,
    schema: FRAMES_SCHEMA,
    content,
  });
  const returned = new Set(result.data.frames.map((frame) => frame.frame_id));
  const missing = ids.filter((id) => !returned.has(id));
  return {
    descriptions: result.data,
    usage: result.usage,
    truncated: result.truncated,
    missingFrameIds: missing,
    model: result.model,
  };
};
