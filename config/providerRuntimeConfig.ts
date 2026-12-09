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
  /** Sent only to models that accept it; see anthropicModelAcceptsTemperature. */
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
 * v3 (2026-12-09): Anthropic defaults moved to the current models
 * (claude-haiku-5-5 / claude-sonnet-5-5, 128k output). Saved configs below v3
 * that still hold the previous defaults (claude-haiku-4-5-20251001,
 * claude-sonnet-4-6, 64k) get the new ones; a model the user picked is kept.
 * The app lists every such change (listRetiredModelReplacements).
 */
export const WRITER_RUNTIME_CONFIG_VERSION = 3;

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
    summaryModel: "claude-haiku-5-5",
    analysisModel: "claude-sonnet-5-5",
    refineModel: "claude-haiku-5-5",
    fallbackModel: "claude-haiku-5-5",
    temperature: 0.2,
    maxOutputTokens: 128_000,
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
 * Retired or shutting-down Anthropic ids that saved browser settings may still
 * hold (older builds defaulted to claude-3-5-*), mapped to the current model of
 * the same tier. Live 4.x ids (claude-haiku-4-5, claude-sonnet-4-6,
 * claude-opus-4-6/4-7/4-8) are not in this table and stay selectable.
 * The UI lists each replacement it made.
 */
export const RETIRED_ANTHROPIC_MODEL_SUCCESSORS: Readonly<Record<string, string>> = Object.freeze({
  "claude-3-5-haiku-latest": "claude-haiku-5-5",
  "claude-3-5-haiku-20241022": "claude-haiku-5-5",
  "claude-3-haiku-20240307": "claude-haiku-5-5",
  "claude-3-5-sonnet-latest": "claude-sonnet-5-5",
  "claude-3-5-sonnet-20241022": "claude-sonnet-5-5",
  "claude-3-5-sonnet-20240620": "claude-sonnet-5-5",
  "claude-3-7-sonnet-latest": "claude-sonnet-5-5",
  "claude-3-7-sonnet-20250219": "claude-sonnet-5-5",
  "claude-3-sonnet-20240229": "claude-sonnet-5-5",
  "claude-sonnet-4-0": "claude-sonnet-5-5",
  "claude-sonnet-4-20250514": "claude-sonnet-5-5",
  "claude-sonnet-4-5": "claude-sonnet-5-5",
  "claude-sonnet-4-5-20250929": "claude-sonnet-5-5",
  "claude-3-opus-latest": "claude-opus-5-5",
  "claude-3-opus-20240229": "claude-opus-5-5",
  "claude-opus-4-0": "claude-opus-5-5",
  "claude-opus-4-20250514": "claude-opus-5-5",
  "claude-opus-4-1": "claude-opus-5-5",
  "claude-opus-4-1-20250805": "claude-opus-5-5",
  // Deprecated, shuts down 2027-01-22.
  "claude-opus-4-5": "claude-opus-5-5",
  "claude-opus-4-5-20251101": "claude-opus-5-5",
});

/** Anthropic defaults before v3, replaced on load when the saved config is older than v3. */
const PREVIOUS_ANTHROPIC_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  summaryModel: "claude-haiku-4-5-20251001",
  analysisModel: "claude-sonnet-4-6",
  refineModel: "claude-haiku-4-5-20251001",
  fallbackModel: "claude-haiku-4-5-20251001",
});
const PREVIOUS_ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS = 64_000;

/**
 * Models that still accept `temperature` (checked live 2026-12-09 with
 * anthropic-version 2023-06-01). claude-haiku-5-5, claude-sonnet-5-5,
 * claude-opus-5-5 and the other current models return 400
 * "`temperature` is deprecated for this model", so the writer leaves it out
 * for every model not listed here and the settings panel says so.
 */
const ANTHROPIC_TEMPERATURE_MODEL_PREFIXES = Object.freeze([
  "claude-haiku-4-5",
  "claude-sonnet-4-6",
  "claude-opus-4-6",
]);

export const anthropicModelAcceptsTemperature = (model: string): boolean =>
  ANTHROPIC_TEMPERATURE_MODEL_PREFIXES.some((prefix) => model.trim().startsWith(prefix));

/** Provider output ceilings (max_tokens) for live models below the 128k default. */
const ANTHROPIC_MODEL_OUTPUT_CEILINGS: ReadonlyArray<readonly [string, number]> = Object.freeze([
  ["claude-haiku-4-5", 64_000],
] as const);

export const anthropicModelMaxOutputTokens = (model: string): number => {
  const match = ANTHROPIC_MODEL_OUTPUT_CEILINGS.find(([prefix]) => model.trim().startsWith(prefix));
  return match ? match[1] : ANTHROPIC_MAX_OUTPUT_TOKENS_LIMIT;
};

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
  /** "retired": the provider shut the old model down; "new-default": it was the previous default. */
  reason: "retired" | "new-default";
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
        replacements.push({ provider, field, from: id, to: table[id], reason: "retired" });
      } else if (
        provider === "anthropic" &&
        id &&
        !isAtLeastVersion(providerRecord, 3) &&
        PREVIOUS_ANTHROPIC_DEFAULTS[field] === id
      ) {
        replacements.push({ provider, field, from: id, to: DEFAULT_ANTHROPIC_WRITER_RUNTIME_CONFIG[field], reason: "new-default" });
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

function isAtLeastVersion(record: Record<string, unknown>, version: number): boolean {
  return typeof record.configVersion === "number" && record.configVersion >= version;
}

/** v2 brought the uncapped output/timeout defaults; saved values from v2 on are the user's own. */
const isCurrentVersion = (record: Record<string, unknown>): boolean => isAtLeastVersion(record, 2);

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

/** Retired id -> successor; a pre-v3 previous default -> the current default; anything else unchanged. */
const upgradeAnthropicModelId = (record: Record<string, unknown>, field: (typeof MODEL_FIELDS)[number]): unknown => {
  const value = migrateRetiredAnthropicModelId(record[field]);
  if (
    typeof value === "string" &&
    !isAtLeastVersion(record, 3) &&
    PREVIOUS_ANTHROPIC_DEFAULTS[field] === value.trim()
  ) {
    return DEFAULT_ANTHROPIC_WRITER_RUNTIME_CONFIG[field];
  }
  return value;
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
    summaryModel: sanitizeModelId(upgradeAnthropicModelId(record, "summaryModel"), fallback.summaryModel),
    analysisModel: sanitizeModelId(upgradeAnthropicModelId(record, "analysisModel"), fallback.analysisModel),
    refineModel: sanitizeModelId(upgradeAnthropicModelId(record, "refineModel"), fallback.refineModel),
    fallbackModel: sanitizeModelId(upgradeAnthropicModelId(record, "fallbackModel"), fallback.fallbackModel),
    temperature: clampNumber(record.temperature, fallback.temperature, 0, 2),
    maxOutputTokens:
      isCurrentVersion(record) &&
      !(!isAtLeastVersion(record, 3) && record.maxOutputTokens === PREVIOUS_ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS)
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
