import test from "node:test";
import assert from "node:assert/strict";
import {
  planAudioChunks,
  stitchChunkTranscripts,
  wordsToTurns,
  formatTurns,
  assignFramesToChapters,
  batchFrames,
  SceneChangeTracker,
  claudeImageTokens,
  type TranscriptWord,
} from "./recordingLogic.ts";
import { estimateRecordingCost, claudeUsageCost } from "./recordingCost.ts";
import { buildBacklogParts, type RecordingResult } from "./recordingResult.ts";
import { extractNovaWords, handleTranscribe, handleNotes, handleFrames, callClaudeJson } from "./recordings.ts";

// ---------------------------------------------------------------- chunk planning

test("chunk plan covers a long recording with overlaps and no gaps", () => {
  const plan = planAudioChunks(3 * 3600 + 17, 900, 15);
  assert.equal(plan.length, 13);
  for (let i = 1; i < plan.length; i += 1) {
    assert.equal(plan[i].start, i * 900);
    assert.ok(plan[i - 1].start + plan[i - 1].duration >= plan[i].start + 15 - 1e-9, "each chunk overlaps the next");
  }
  const last = plan[plan.length - 1];
  assert.ok(Math.abs(last.start + last.duration - (3 * 3600 + 17)) < 1e-9, "last chunk ends at the end");
  assert.deepEqual(planAudioChunks(0, 900, 15), []);
  assert.equal(planAudioChunks(600, 900, 15).length, 1);
});

// ---------------------------------------------------------------- stitching

/** Builds a synthetic two-speaker word stream: speaker alternates every 10 words, 0.5 s per word. */
const syntheticWords = (count: number): TranscriptWord[] =>
  Array.from({ length: count }, (_, i) => ({
    word: `w${i}`,
    start: i * 0.5,
    end: i * 0.5 + 0.4,
    speaker: Math.floor(i / 10) % 2,
  }));

/** Slices the global stream into chunk-relative words, renaming speakers as the chunk's own diarizer might. */
const chunkOf = (all: TranscriptWord[], start: number, duration: number, swap: boolean) => ({
  chunkStart: start,
  words: all
    .filter((w) => w.start >= start && w.end <= start + duration)
    .map((w) => ({ ...w, start: w.start - start, end: w.end - start, speaker: swap ? 1 - w.speaker : w.speaker })),
});

test("stitching keeps every word exactly once and links speakers across chunks", () => {
  const all = syntheticWords(3000); // 25 minutes
  const plan = planAudioChunks(1500, 600, 15);
  const chunks = plan.map((p, i) => chunkOf(all, p.start, p.duration, i % 2 === 1));
  const result = stitchChunkTranscripts(chunks);
  assert.deepEqual(result.words.map((w) => w.word), all.map((w) => w.word), "no word lost or doubled");
  assert.deepEqual(result.words.map((w) => w.speaker), all.map((w) => w.speaker), "speaker ids are consistent");
  assert.deepEqual(result.speakers, [0, 1]);
  assert.deepEqual(result.unlinkedBoundaries, []);
});

test("stitching gives new speaker ids when the overlap cannot link them, and reports it", () => {
  const result = stitchChunkTranscripts([
    { chunkStart: 0, words: [{ word: "hello", start: 0, end: 0.4, speaker: 0 }] },
    { chunkStart: 600, words: [{ word: "later", start: 20, end: 20.4, speaker: 0 }] },
  ]);
  assert.equal(result.words.length, 2);
  assert.notEqual(result.words[0].speaker, result.words[1].speaker);
  assert.deepEqual(result.unlinkedBoundaries, [1]);
});

test("turns group by speaker and format with timestamps and names", () => {
  const turns = wordsToTurns(syntheticWords(25));
  assert.equal(turns.length, 3);
  const text = formatTurns(turns, { 0: "Maya" });
  assert.match(text, /^\[00:00\] Maya: w0 w1/);
  assert.match(text, /\[00:05\] Speaker 2: w10/);
});

// ---------------------------------------------------------------- frames

test("scene tracker keeps the first frame and settled changes, merges repeats", () => {
  const screen = (value: number) => new Uint8Array(64 * 36).fill(value);
  const tracker = new SceneChangeTracker();
  const decisions = [
    tracker.decide({ time: 0.5, thumb: screen(10) }), // first: keep
    tracker.decide({ time: 1.5, thumb: screen(10) }), // same: skip
    tracker.decide({ time: 2.5, thumb: screen(120) }), // changed, not settled: skip
    tracker.decide({ time: 3.5, thumb: screen(120) }), // settled: keep
    tracker.decide({ time: 4.5, thumb: screen(200) }), // changing
    tracker.decide({ time: 5.5, thumb: screen(10) }), // back to slide 1 but not settled
    tracker.decide({ time: 6.5, thumb: screen(10) }), // settled on slide 1 again: duplicate
  ].map((d) => d.action);
  assert.deepEqual(decisions, ["keep", "skip", "skip", "keep", "skip", "skip", "duplicate"]);
});

test("every frame is assigned to a chapter, including ones outside all ranges", () => {
  const frames = [0, 50, 100, 400, 999].map((time, i) => ({ id: `f${i}`, time }));
  const groups = assignFramesToChapters(frames, [{ start: 10, end: 100 }, { start: 100, end: 300 }]);
  assert.deepEqual(groups.map((g) => g.map((f) => f.id)), [["f0", "f1"], ["f2", "f3", "f4"]]);
});

test("frame batching never drops a frame, respecting count and byte limits", () => {
  const frames = Array.from({ length: 47 }, (_, i) => ({ id: `f${i}`, time: i, bytes: i === 5 ? 50_000_000 : 300_000 }));
  const batches = batchFrames(frames, 20, 24 * 1024 * 1024);
  assert.equal(batches.flat().length, 47);
  assert.ok(batches.every((b) => b.length <= 20));
  assert.ok(batches.some((b) => b.length === 1 && b[0].id === "f5"), "oversized frame gets its own batch");
});

test("image token estimate follows the 28px patch rule", () => {
  assert.equal(claudeImageTokens(1920, 1080), 69 * 39);
  assert.ok(claudeImageTokens(4000, 3000) <= 4784);
});

// ---------------------------------------------------------------- cost

test("cost estimate prices transcription, notes, frames and backlog", () => {
  const noFrames = estimateRecordingCost({ durationSeconds: 3600, frames: [] });
  assert.ok(Math.abs(noFrames.transcription - 60 * 0.0052) < 1e-9);
  assert.equal(noFrames.frames, 0);
  const withFrames = estimateRecordingCost({ durationSeconds: 3600, frames: Array(30).fill({ width: 1920, height: 1080 }) });
  assert.equal(withFrames.frameInputTokens, 30 * 2691);
  assert.ok(withFrames.frames > 0.3 && withFrames.frames < 1, `frames cost ${withFrames.frames}`);
  assert.ok(Math.abs(claudeUsageCost({ input_tokens: 1_000_000, output_tokens: 1_000_000 }) - 24) < 1e-9);
});

// ---------------------------------------------------------------- backlog parts

test("backlog parts carry each chapter's on-screen content and every transcript turn", () => {
  const turns = wordsToTurns(syntheticWords(400)); // 200 s
  const result: RecordingResult = {
    fileName: "sprint.mp4",
    durationSeconds: 200,
    turns,
    speakerNames: { 0: "Maya", 1: "Ravi" },
    notes: {
      summary: "s",
      chapters: [
        { title: "Payment", start_seconds: 0, end_seconds: 90, summary: "pay" },
        { title: "Bugs", start_seconds: 90, end_seconds: 200, summary: "bugs" },
      ],
      decisions: [{ text: "Fix BUG-218 first", timestamp_seconds: 120 }],
      action_items: [{ owner: "Ravi", task: "Webhook queue", due: "Friday", timestamp_seconds: 150 }],
      open_questions: [],
    },
    frameNotes: [
      { id: "f1", time: 10, alsoShownAt: [], description: "Payment screen with error banner", visibleText: "Error PAY-4012: Card token expired", chapterIndex: 0 },
      { id: "f2", time: 95, alsoShownAt: [180], description: "Bug table", visibleText: "BUG-218 | Promo code accepted twice", chapterIndex: 1 },
    ],
    chapterScreenNotes: ["", ""],
    framesCaptured: 2,
    warnings: [],
    cost: { audioMinutes: 3.3, transcriptionUsd: 0, notesUsage: { input_tokens: 0, output_tokens: 0 }, framesUsage: { input_tokens: 0, output_tokens: 0 }, notesUsd: 0, framesUsd: 0, totalUsd: 0 },
  };
  const parts = buildBacklogParts(result);
  assert.equal(parts.length, 3);
  assert.match(parts[0], /ON-SCREEN CONTENT/);
  assert.match(parts[0], /PAY-4012/);
  assert.doesNotMatch(parts[0], /BUG-218 \| Promo/);
  assert.match(parts[1], /shown again at 03:00/);
  assert.match(parts[2], /Action item \[02:30\]: Ravi: Webhook queue \(due Friday\)/);
  const transcriptLines = parts.slice(0, 2).join("\n").split("\n").filter((l) => /^\[\d\d:\d\d\] (Maya|Ravi):/.test(l));
  assert.equal(transcriptLines.length, turns.length, "every turn is in exactly one chapter part");
});

// ---------------------------------------------------------------- worker handlers

const novaOutput = {
  results: {
    channels: [{ alternatives: [{ transcript: "hi there", words: [
      { word: "hi", punctuated_word: "Hi", start: 0.1, end: 0.3, speaker: 0, confidence: 0.9 },
      { word: "there", punctuated_word: "there.", start: 0.4, end: 0.7, speaker: 1, confidence: 0.8 },
    ] }] }],
  },
};

test("Nova-3 output is reduced to words with speakers", () => {
  const { words } = extractNovaWords(novaOutput);
  assert.deepEqual(words.map((w) => [w.word, w.speaker]), [["Hi", 0], ["there.", 1]]);
});

test("transcribe passes a stream body with diarization and stores nothing", async () => {
  let seen: Record<string, unknown> | null = null;
  const ai = {
    run: async (model: string, input: Record<string, unknown>) => {
      assert.equal(model, "@cf/deepgram/nova-3");
      seen = input;
      return novaOutput;
    },
  };
  const request = new Request("https://x/api/recordings/transcribe", { method: "POST", headers: { "content-type": "audio/ogg" }, body: new Uint8Array([1, 2, 3]) });
  const out = await handleTranscribe(request, ai);
  assert.equal((out.words as unknown[]).length, 2);
  const audio = (seen as unknown as { audio: { body: unknown; contentType: string }; diarize: boolean });
  assert.ok(audio.audio.body instanceof ReadableStream);
  assert.equal(audio.audio.contentType, "audio/ogg");
  assert.equal(audio.diarize, true);
});

test("transcribe reports a Workers AI failure clearly", async () => {
  const ai = { run: async () => { throw new Error("3046: Request timeout"); } };
  const request = new Request("https://x/", { method: "POST", headers: { "content-type": "audio/ogg" }, body: new Uint8Array([1]) });
  await assert.rejects(handleTranscribe(request, ai), /Nova-3\) failed: 3046: Request timeout/);
});

/** Fake Anthropic streaming endpoint returning `json` as the text, with a stop reason. */
const fakeClaude = (json: string, stopReason = "end_turn", capture?: (body: Record<string, unknown>) => void) =>
  async (_url: string, init?: RequestInit) => {
    if (capture) capture(JSON.parse(String(init?.body)));
    const events = [
      { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: 1200, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: json.slice(0, 10) } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: json.slice(10) } },
      { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 345 } },
      { type: "message_stop" },
    ];
    const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };

test("notes call uses Opus 5.5 with structured output, effort and fallbacks, and reports usage", async () => {
  const notes = { summary: "S", chapters: [], decisions: [], action_items: [], open_questions: [] };
  let body: Record<string, unknown> = {};
  const out = await handleNotes({ transcript: "[00:00] Speaker 1: hi", durationSeconds: 60 }, "key", fakeClaude(JSON.stringify(notes), "end_turn", (b) => { body = b; }));
  assert.deepEqual(out.notes, notes);
  assert.deepEqual(out.usage, { input_tokens: 1200, output_tokens: 345 });
  assert.equal(body.model, "claude-opus-5-5");
  assert.equal(body.stream, true);
  assert.equal(body.fallbacks, "default");
  const config = body.output_config as { effort: string; format: { type: string } };
  assert.equal(config.effort, "high");
  assert.equal(config.format.type, "json_schema");
  assert.equal("temperature" in body, false);
});

test("a reply cut off at max_tokens is an explicit error, not a silent partial", async () => {
  await assert.rejects(
    callClaudeJson({ apiKey: "k", system: "s", content: [{ type: "text", text: "t" }], schema: {}, fetchImpl: fakeClaude('{"summary": "cut', "max_tokens"), maxTokens: 10 }),
    /output limit/,
  );
});

test("a refusal is reported", async () => {
  await assert.rejects(
    callClaudeJson({ apiKey: "k", system: "s", content: [{ type: "text", text: "t" }], schema: {}, fetchImpl: fakeClaude("", "refusal") }),
    /declined/,
  );
});

test("frames call sends every image with its timestamp and flags missing descriptions", async () => {
  let body: Record<string, unknown> = {};
  const reply = { frames: [{ frame_id: "f1", description: "Payment screen", visible_text: "PAY-4012" }], chapter_screen_notes: "n" };
  const out = await handleFrames(
    { chapterTitle: "Payment", transcript: "t", frames: [
      { id: "f1", time: 12, alsoShownAt: [300], jpegBase64: "AAAA" },
      { id: "f2", time: 40, alsoShownAt: [], jpegBase64: "BBBB" },
    ] },
    "key",
    fakeClaude(JSON.stringify(reply), "end_turn", (b) => { body = b; }),
  );
  const content = (body.messages as Array<{ content: Array<{ type: string; text?: string }> }>)[0].content;
  assert.equal(content.filter((c) => c.type === "image").length, 2);
  assert.ok(content.some((c) => c.text === "Frame f1 at 12s (also shown at 300s):"));
  assert.deepEqual(out.missingFrameIds, ["f2"]);
});

test("frames call rejects more than 20 images (the browser batches them)", async () => {
  const frames = Array.from({ length: 21 }, (_, i) => ({ id: `f${i}`, time: i, jpegBase64: "A" }));
  await assert.rejects(handleFrames({ frames }, "key", fakeClaude("{}")), /at most 20/);
});
