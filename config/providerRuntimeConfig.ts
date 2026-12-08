import type { WriterProviderId } from "./providerContracts.ts";
import {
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
  summaryModel: "gpt-4.1-mini",
  analysisModel: "gpt-4.1",
  refineModel: "gpt-4.1-mini",
  fallbackModel: "gpt-4.1-mini",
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
]);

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
    summaryModel: sanitizeModelId(record.summaryModel, fallback.summaryModel),
    analysisModel: sanitizeModelId(record.analysisModel, fallback.analysisModel),
    refineModel: sanitizeModelId(record.refineModel, fallback.refineModel),
    fallbackModel: sanitizeModelId(record.fallbackModel, fallback.fallbackModel),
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
