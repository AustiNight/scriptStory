/**
 * Cost estimate for "Import recording", shown before any paid step.
 *
 * Prices checked 2026-12-08:
 * - Workers AI @cf/deepgram/nova-3 over HTTP: $0.0052 per audio minute
 *   https://developers.cloudflare.com/workers-ai/models/nova-3/
 * - Claude Opus 5.5: $4 input / $20 output per million tokens;
 *   Claude Sonnet 4.6: $3 / $15 (the backlog analysis model)
 *   https://platform.claude.com/docs/en/about-claude/pricing
 * - Images on Claude 4.7+ models: ceil(w/28) x ceil(h/28) visual tokens,
 *   long edge up to 2576 px, at most 4784 tokens per image
 *   https://platform.claude.com/docs/en/build-with-claude/vision
 *
 * Token counts are estimates (Opus 5.5's tokenizer makes ~1.3 tokens per
 * English word plus thinking tokens, billed as output). The real usage of
 * every Claude call is reported back and shown after processing.
 */
import { claudeImageTokens } from "./recordingLogic.ts";

export const PRICES = {
  nova3PerMinute: 0.0052,
  opusInputPerMTok: 4,
  opusOutputPerMTok: 20,
  backlogInputPerMTok: 3,
  backlogOutputPerMTok: 15,
} as const;

export const PRICE_SOURCES = [
  "Workers AI Nova-3: developers.cloudflare.com/workers-ai/models/nova-3 ($0.0052/audio min)",
  "Claude Opus 5.5 $4/$20 and Sonnet 4.6 $3/$15 per MTok: platform.claude.com/docs/en/about-claude/pricing",
  "Image tokens ceil(w/28) x ceil(h/28): platform.claude.com/docs/en/build-with-claude/vision",
] as const;

const WORDS_PER_MINUTE = 140;
const TOKENS_PER_WORD = 1.35;

export interface RecordingCostInput {
  durationSeconds: number;
  frames: Array<{ width: number; height: number }>;
  /** Expected number of chapters (for per-chapter calls); estimated from duration if absent. */
  chapters?: number;
}

export interface RecordingCostEstimate {
  transcription: number;
  notes: number;
  frames: number;
  backlog: number;
  total: number;
  frameCount: number;
  frameInputTokens: number;
  frameOutputTokens: number;
  transcriptTokens: number;
}

const usd = (tokens: number, perMTok: number): number => (tokens / 1_000_000) * perMTok;

export const estimateRecordingCost = (input: RecordingCostInput): RecordingCostEstimate => {
  const minutes = Math.max(0, input.durationSeconds) / 60;
  const transcriptTokens = Math.round(minutes * WORDS_PER_MINUTE * TOKENS_PER_WORD);
  // Measured 2026-12-08: Opus made 9 chapters for a 10-minute, 9-topic meeting.
  const chapters = input.chapters ?? Math.max(1, Math.round(3 + minutes / 6));

  const transcription = minutes * PRICES.nova3PerMinute;

  // Notes: whole transcript in, structured notes + thinking out.
  const notesIn = transcriptTokens + 1_500;
  const notesOut = 3_000 + Math.round(transcriptTokens * 0.25);
  const notes = usd(notesIn, PRICES.opusInputPerMTok) + usd(notesOut, PRICES.opusOutputPerMTok);

  // Frames: images + that chapter's transcript in; measured ~670 output tokens per frame
  // (description + visible text + thinking) on the 2026-12-08 test.
  const frameInputTokens = input.frames.reduce((sum, frame) => sum + claudeImageTokens(frame.width, frame.height), 0);
  const frameCount = input.frames.length;
  const frameOutputTokens = frameCount > 0 ? frameCount * 600 + chapters * 500 : 0;
  const frameContextTokens = frameCount > 0 ? transcriptTokens + chapters * 800 : 0;
  const frames =
    usd(frameInputTokens + frameContextTokens, PRICES.opusInputPerMTok) +
    usd(frameOutputTokens, PRICES.opusOutputPerMTok);

  // Backlog: existing analysis, one call per chapter plus one for decisions/actions, on the
  // writer model (prompt + board context ~6k tokens in, ~5k out per call, from the test's timing).
  const backlogCalls = chapters + 1;
  const backlogIn = transcriptTokens + backlogCalls * 6_000 + frameCount * 250;
  const backlogOut = backlogCalls * 5_000;
  const backlog = usd(backlogIn, PRICES.backlogInputPerMTok) + usd(backlogOut, PRICES.backlogOutputPerMTok);

  return {
    transcription,
    notes,
    frames,
    backlog,
    total: transcription + notes + frames + backlog,
    frameCount,
    frameInputTokens,
    frameOutputTokens,
    transcriptTokens,
  };
};

/** Actual Claude cost from reported usage. */
export const claudeUsageCost = (
  usage: { input_tokens?: number; output_tokens?: number },
  model: "opus" | "backlog" = "opus",
): number =>
  model === "opus"
    ? usd(usage.input_tokens || 0, PRICES.opusInputPerMTok) + usd(usage.output_tokens || 0, PRICES.opusOutputPerMTok)
    : usd(usage.input_tokens || 0, PRICES.backlogInputPerMTok) + usd(usage.output_tokens || 0, PRICES.backlogOutputPerMTok);
