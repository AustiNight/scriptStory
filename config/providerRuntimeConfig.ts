import type { WriterProviderId } from "./providerContracts.ts";
import {
  RETIRED_OPENAI_MODEL_SUCCESSORS,
  sanitizeOpenAiResponsesModelId,
  type OpenAiReasoningEffort,
} from "./openAiModelCatalog.ts";

export interface OpenAIWriterRuntimeConfig {
  summaryModel: string;
  analysisModel: string;
  refineModel: string;
  fallbackModel: string;
  reasoningEffort: OpenAiReasoningEffort;
  temperature: number;
  maxOutputTokens: number;
  requestTimeoutMs: number;
  maxRetries: number;
  configVersion?: number;
}

export interface AnthropicWriterRuntimeConfig {
  summaryModel: string;
  analysisModel: string;
  refineModel: string;
  fallbackModel: string;
  temperature: number;
  maxOutputTokens: number;
  requestTimeoutMs: number;
  maxRetries: number;
  configVersion?: number;
}

/**
 * Bumped when defaults change in a way saved browser settings must not keep.
 * v2 (2026-12-08): the old 900-token output cap and 20 s timeout silently cut
 * long backlog analyses short. Saved configs without v2 get the new
 * maxOutputTokens/requestTimeoutMs defaults; other saved choices are kept.
 */
export const WRITER_RUNTIME_CONFIG_VERSION = 2;

/** Output ceilings: the providers' real limits (streaming is used for analysis). */
export const ANTHROPIC_MAX_OUTPUT_TOKENS_LIMIT = 128_000;
export const OPENAI_MAX_OUTPUT_TOKENS_LIMIT = 128_000;
export const WRITER_REQUEST_TIMEOUT_LIMIT_MS = 900_000;

export interface WriterProviderRuntimeConfig {
  openai: OpenAIWriterRuntimeConfig;
  anthropic: AnthropicWriterRuntimeConfig;
}

export const DEFAULT_OPENAI_WRITER_RUNTIME_CONFIG: OpenAIWriterRuntimeConfig = Object.freeze({
  // gpt-4.1 / gpt-4.1-mini shut down 2027-01-14; gpt-6-luna is OpenAI's named successor
  // and keeps the non-reasoning behaviour (effort "none" + temperature).
  summaryModel: "gpt-6-luna",
  analysisModel: "gpt-6-luna",
  refineModel: "gpt-6-luna",
  fallbackModel: "gpt-6-luna",
  reasoningEffort: "none",
  temperature: 0.2,
  maxOutputTokens: 32_000,
  requestTimeoutMs: 600_000,
  maxRetries: 2,
  configVersion: WRITER_RUNTIME_CONFIG_VERSION,
});

export const DEFAULT_ANTHROPIC_WRITER_RUNTIME_CONFIG: AnthropicWriterRuntimeConfig =
  Object.freeze({
    summaryModel: "claude-haiku-4-5-20251001",
    analysisModel: "claude-sonnet-4-6",
    refineModel: "claude-haiku-4-5-20251001",
    fallbackModel: "claude-haiku-4-5-20251001",
    temperature: 0.2,
    maxOutputTokens: 64_000,
    requestTimeoutMs: 600_000,
    maxRetries: 2,
    configVersion: WRITER_RUNTIME_CONFIG_VERSION,
  });

export const DEFAULT_WRITER_PROVIDER_RUNTIME_CONFIG: WriterProviderRuntimeConfig = Object.freeze({
  openai: { ...DEFAULT_OPENAI_WRITER_RUNTIME_CONFIG },
  anthropic: { ...DEFAULT_ANTHROPIC_WRITER_RUNTIME_CONFIG },
});

const asRecord = (value: unknown): Record<string, unknown> | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
};

const MODEL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,120}$/;
const OPENAI_REASONING_EFFORT_SET = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * Retired Anthropic ids that saved browser settings may still hold (older builds
 * defaulted to claude-3-5-*). Mapped to a live model that still accepts the
 * temperature this writer sends; the UI lists each replacement it made.
 */
export const RETIRED_ANTHROPIC_MODEL_SUCCESSORS: Readonly<Record<string, string>> = Object.freeze({
  "claude-3-5-haiku-latest": "claude-haiku-4-5-20251001",
  "claude-3-5-haiku-20241022": "claude-haiku-4-5-20251001",
  "claude-3-haiku-20240307": "claude-haiku-4-5-20251001",
  "claude-3-5-sonnet-latest": "claude-sonnet-4-6",
  "claude-3-5-sonnet-20241022": "claude-sonnet-4-6",
  "claude-3-5-sonnet-20240620": "claude-sonnet-4-6",
  "claude-3-7-sonnet-latest": "claude-sonnet-4-6",
  "claude-3-7-sonnet-20250219": "claude-sonnet-4-6",
  "claude-3-sonnet-20240229": "claude-sonnet-4-6",
  "claude-sonnet-4-0": "claude-sonnet-4-6",
  "claude-sonnet-4-20250514": "claude-sonnet-4-6",
  "claude-sonnet-4-5": "claude-sonnet-4-6",
  "claude-sonnet-4-5-20250929": "claude-sonnet-4-6",
  "claude-3-opus-latest": "claude-opus-4-6",
  "claude-3-opus-20240229": "claude-opus-4-6",
  "claude-opus-4-0": "claude-opus-4-6",
  "claude-opus-4-20250514": "claude-opus-4-6",
  "claude-opus-4-1": "claude-opus-4-6",
  "claude-opus-4-1-20250805": "claude-opus-4-6",
});

const migrateRetiredAnthropicModelId = (value: unknown): unknown =>
  typeof value === "string" && Object.prototype.hasOwnProperty.call(RETIRED_ANTHROPIC_MODEL_SUCCESSORS, value.trim())
    ? RETIRED_ANTHROPIC_MODEL_SUCCESSORS[value.trim()]
    : value;

const MODEL_FIELDS = ["summaryModel", "analysisModel", "refineModel", "fallbackModel"] as const;

export interface RetiredModelReplacement {
  provider: "openai" | "anthropic";
  field: (typeof MODEL_FIELDS)[number];
  from: string;
  to: string;
}

/**
 * Lists the retired model ids in a saved (raw) writer config and what they are
 * replaced with, so the app can tell the user instead of switching silently.
 */
export const listRetiredModelReplacements = (value: unknown): RetiredModelReplacement[] => {
  const record = asRecord(value);
  if (!record) {
    return [];
  }

  const replacements: RetiredModelReplacement[] = [];
  const tables = [
    ["openai", RETIRED_OPENAI_MODEL_SUCCESSORS],
    ["anthropic", RETIRED_ANTHROPIC_MODEL_SUCCESSORS],
  ] as const;
  // Accepts the full { openai, anthropic } config or one provider's flat config
  // (what the browser sends with each request).
  const isNested = Boolean(asRecord(record.openai) || asRecord(record.anthropic));
  for (const [provider, table] of tables) {
    const providerRecord = isNested ? asRecord(record[provider]) : record;
    if (!providerRecord) {
      continue;
    }

    for (const field of MODEL_FIELDS) {
      const raw = providerRecord[field];
      const id = typeof raw === "string" ? raw.trim() : "";
      if (id && Object.prototype.hasOwnProperty.call(table, id)) {
        replacements.push({ provider, field, from: id, to: table[id] });
      }
    }
  }

  return replacements;
};

const sanitizeModelId = (value: unknown, fallback: string): string => {
  if (typeof value !== "string") {
    return fallback;
  }

  const trimmed = value.trim();
  if (!trimmed || !MODEL_ID_PATTERN.test(trimmed)) {
    return fallback;
  }

  return trimmed;
};

const clampNumber = (value: unknown, fallback: number, min: number, max: number): number => {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseFloat(value)
        : Number.NaN;

  if (!Number.isFinite(parsed)) {
    return fallback;
  }

  if (parsed < min) {
    return min;
  }

  if (parsed > max) {
    return max;
  }

  return Number(parsed.toFixed(3));
};

const clampInteger = (value: unknown, fallback: number, min: number, max: number): number => {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseInt(value, 10)
        : Number.NaN;

  if (!Number.isFinite(parsed)) {
    return fallback;
  }

  const rounded = Math.round(parsed);
  if (rounded < min) {
    return min;
  }

  if (rounded > max) {
    return max;
  }

  return rounded;
};

const isCurrentVersion = (record: Record<string, unknown>): boolean =>
  typeof record.configVersion === "number" && record.configVersion >= WRITER_RUNTIME_CONFIG_VERSION;

export const sanitizeOpenAIWriterRuntimeConfig = (value: unknown): OpenAIWriterRuntimeConfig => {
  const fallback = DEFAULT_OPENAI_WRITER_RUNTIME_CONFIG;
  const record = asRecord(value);

  if (!record) {
    return { ...fallback };
  }

  const summaryModel = sanitizeOpenAiResponsesModelId(
    sanitizeModelId(record.summaryModel, fallback.summaryModel),
    fallback.summaryModel,
  );
  const analysisModel = sanitizeOpenAiResponsesModelId(
    sanitizeModelId(record.analysisModel, fallback.analysisModel),
    fallback.analysisModel,
  );
  const refineModel = sanitizeOpenAiResponsesModelId(
    sanitizeModelId(record.refineModel, fallback.refineModel),
    fallback.refineModel,
  );
  const fallbackModel = sanitizeOpenAiResponsesModelId(
    sanitizeModelId(record.fallbackModel, fallback.fallbackModel),
    fallback.fallbackModel,
  );
  const reasoningEffortCandidate =
    typeof record.reasoningEffort === "string"
      ? record.reasoningEffort.trim().toLowerCase()
      : "";
  const reasoningEffort = OPENAI_REASONING_EFFORT_SET.has(reasoningEffortCandidate)
    ? (reasoningEffortCandidate as OpenAiReasoningEffort)
    : fallback.reasoningEffort;

  return {
    summaryModel,
    analysisModel,
    refineModel,
    fallbackModel,
    reasoningEffort,
    temperature: clampNumber(record.temperature, fallback.temperature, 0, 2),
    maxOutputTokens: isCurrentVersion(record)
      ? clampInteger(record.maxOutputTokens, fallback.maxOutputTokens, 64, OPENAI_MAX_OUTPUT_TOKENS_LIMIT)
      : fallback.maxOutputTokens,
    requestTimeoutMs: isCurrentVersion(record)
      ? clampInteger(record.requestTimeoutMs, fallback.requestTimeoutMs, 5_000, WRITER_REQUEST_TIMEOUT_LIMIT_MS)
      : fallback.requestTimeoutMs,
    maxRetries: clampInteger(record.maxRetries, fallback.maxRetries, 0, 4),
    configVersion: WRITER_RUNTIME_CONFIG_VERSION,
  };
};

export const sanitizeAnthropicWriterRuntimeConfig = (
  value: unknown,
): AnthropicWriterRuntimeConfig => {
  const fallback = DEFAULT_ANTHROPIC_WRITER_RUNTIME_CONFIG;
  const record = asRecord(value);

  if (!record) {
    return { ...fallback };
  }

  return {
    summaryModel: sanitizeModelId(migrateRetiredAnthropicModelId(record.summaryModel), fallback.summaryModel),
    analysisModel: sanitizeModelId(migrateRetiredAnthropicModelId(record.analysisModel), fallback.analysisModel),
    refineModel: sanitizeModelId(migrateRetiredAnthropicModelId(record.refineModel), fallback.refineModel),
    fallbackModel: sanitizeModelId(migrateRetiredAnthropicModelId(record.fallbackModel), fallback.fallbackModel),
    temperature: clampNumber(record.temperature, fallback.temperature, 0, 2),
    maxOutputTokens: isCurrentVersion(record)
      ? clampInteger(record.maxOutputTokens, fallback.maxOutputTokens, 64, ANTHROPIC_MAX_OUTPUT_TOKENS_LIMIT)
      : fallback.maxOutputTokens,
    requestTimeoutMs: isCurrentVersion(record)
      ? clampInteger(record.requestTimeoutMs, fallback.requestTimeoutMs, 5_000, WRITER_REQUEST_TIMEOUT_LIMIT_MS)
      : fallback.requestTimeoutMs,
    maxRetries: clampInteger(record.maxRetries, fallback.maxRetries, 0, 4),
    configVersion: WRITER_RUNTIME_CONFIG_VERSION,
  };
};

export const sanitizeWriterProviderRuntimeConfig = (value: unknown): WriterProviderRuntimeConfig => {
  const record = asRecord(value);
  const openai = record
    ? sanitizeOpenAIWriterRuntimeConfig(record.openai)
    : { ...DEFAULT_OPENAI_WRITER_RUNTIME_CONFIG };
  const anthropic = record
    ? sanitizeAnthropicWriterRuntimeConfig(record.anthropic)
    : { ...DEFAULT_ANTHROPIC_WRITER_RUNTIME_CONFIG };

  return { openai, anthropic };
};

export const getWriterProviderRuntimeConfig = (
  config: WriterProviderRuntimeConfig,
  providerId: WriterProviderId,
): unknown => {
  if (providerId === "openai") {
    return config.openai;
  }

  if (providerId === "anthropic") {
    return config.anthropic;
  }

  return undefined;
};
