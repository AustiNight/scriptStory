export type OpenAiApiSurface = "responses" | "chat_completions";
export type OpenAiTemperatureSupport = "always" | "never" | "reasoning_none";
export type OpenAiReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface OpenAiModelCapabilities {
  id: string;
  label: string;
  supportedApis: readonly OpenAiApiSurface[];
  supportsReasoning: boolean;
  supportedReasoningEfforts: readonly OpenAiReasoningEffort[];
  defaultReasoningEffort: OpenAiReasoningEffort | null;
  temperatureSupport: OpenAiTemperatureSupport;
  supportsMaxOutputTokens: boolean;
}

export interface OpenAiModelOption {
  id: string;
  label: string;
}

const ALL_REASONING_EFFORTS: readonly OpenAiReasoningEffort[] = Object.freeze([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * Responses-compatible OpenAI models offered in the picker.
 * Checked against the live GET /v1/models list and probed on 2026-12-09:
 * the gpt-6 / gpt-5.6 models accept reasoning effort none|low|medium|high|xhigh|max
 * (gpt-6.2-sol: low..max, no "none") and accept temperature only with effort "none".
 * gpt-4.1, gpt-4.1-mini, gpt-4.1-nano, gpt-5, gpt-5-mini, gpt-5-nano and
 * gpt-5.2-codex were removed: retired or shutting down (see RETIRED_OPENAI_MODEL_SUCCESSORS).
 */
const OPENAI_MODELS: readonly OpenAiModelCapabilities[] = Object.freeze([
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    supportedApis: Object.freeze(["responses", "chat_completions"]),
    supportsReasoning: true,
    supportedReasoningEfforts: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
    defaultReasoningEffort: "medium",
    temperatureSupport: "never",
    supportsMaxOutputTokens: true,
  },
  {
    id: "gpt-6.1-terra",
    label: "GPT-6.1 Terra",
    supportedApis: Object.freeze(["responses", "chat_completions"]),
    supportsReasoning: true,
    supportedReasoningEfforts: Object.freeze(["none", "low", "medium", "high", "xhigh", "max"]),
    defaultReasoningEffort: "none",
    temperatureSupport: "reasoning_none",
    supportsMaxOutputTokens: true,
  },
  {
    id: "gpt-6-luna",
    label: "GPT-6 Luna",
    supportedApis: Object.freeze(["responses", "chat_completions"]),
    supportsReasoning: true,
    supportedReasoningEfforts: Object.freeze(["none", "low", "medium", "high", "xhigh", "max"]),
    defaultReasoningEffort: "none",
    temperatureSupport: "reasoning_none",
    supportsMaxOutputTokens: true,
  },
  {
    id: "gpt-5.6-sol",
    label: "GPT-5.6 Sol",
    supportedApis: Object.freeze(["responses", "chat_completions"]),
    supportsReasoning: true,
    supportedReasoningEfforts: Object.freeze(["none", "low", "medium", "high", "xhigh", "max"]),
    defaultReasoningEffort: "none",
    temperatureSupport: "reasoning_none",
    supportsMaxOutputTokens: true,
  },
  {
    id: "gpt-5.6-terra",
    label: "GPT-5.6 Terra",
    supportedApis: Object.freeze(["responses", "chat_completions"]),
    supportsReasoning: true,
    supportedReasoningEfforts: Object.freeze(["none", "low", "medium", "high", "xhigh", "max"]),
    defaultReasoningEffort: "none",
    temperatureSupport: "reasoning_none",
    supportsMaxOutputTokens: true,
  },
  {
    id: "gpt-5.6-luna",
    label: "GPT-5.6 Luna",
    supportedApis: Object.freeze(["responses", "chat_completions"]),
    supportsReasoning: true,
    supportedReasoningEfforts: Object.freeze(["none", "low", "medium", "high", "xhigh", "max"]),
    defaultReasoningEffort: "none",
    temperatureSupport: "reasoning_none",
    supportsMaxOutputTokens: true,
  },
  {
    id: "gpt-5.2",
    label: "GPT-5.2",
    supportedApis: Object.freeze(["responses", "chat_completions"]),
    supportsReasoning: true,
    supportedReasoningEfforts: Object.freeze(["none", "low", "medium", "high", "xhigh"]),
    defaultReasoningEffort: "none",
    temperatureSupport: "reasoning_none",
    supportsMaxOutputTokens: true,
  },
]);

/**
 * Retired or shutting-down model ids that saved settings may still hold, mapped to
 * the successor OpenAI's deprecation page names. Applied where settings are read;
 * the UI lists every replacement it made (see listRetiredModelReplacements).
 */
export const RETIRED_OPENAI_MODEL_SUCCESSORS: Readonly<Record<string, string>> = Object.freeze({
  "gpt-4.1": "gpt-6-luna",
  "gpt-4.1-2025-04-14": "gpt-6-luna",
  "gpt-4.1-mini": "gpt-6-luna",
  "gpt-4.1-mini-2025-04-14": "gpt-6-luna",
  "gpt-4.1-nano": "gpt-5.6-luna",
  "gpt-4.1-nano-2025-04-14": "gpt-5.6-luna",
  "gpt-5": "gpt-6.2-sol",
  "gpt-5-2025-08-07": "gpt-6.2-sol",
  "gpt-5-mini": "gpt-6.1-terra",
  "gpt-5-mini-2025-08-07": "gpt-6.1-terra",
  "gpt-5-nano": "gpt-6-luna",
  "gpt-5-nano-2025-08-07": "gpt-6-luna",
  "gpt-5.2-codex": "gpt-5.6-sol",
});

export const migrateRetiredOpenAiModelId = (value: unknown): unknown =>
  typeof value === "string" && Object.prototype.hasOwnProperty.call(RETIRED_OPENAI_MODEL_SUCCESSORS, value.trim())
    ? RETIRED_OPENAI_MODEL_SUCCESSORS[value.trim()]
    : value;

const OPENAI_MODEL_MAP: ReadonlyMap<string, OpenAiModelCapabilities> = new Map(
  OPENAI_MODELS.map((model) => [model.id, model]),
);

export const OPENAI_RESPONSES_MODEL_OPTIONS: readonly OpenAiModelOption[] = Object.freeze(
  OPENAI_MODELS.filter((model) => model.supportedApis.includes("responses")).map((model) => ({
    id: model.id,
    label: model.label,
  })),
);

const DEFAULT_OPENAI_RESPONSES_MODEL_ID = "gpt-6-luna";

const DEFAULT_OPENAI_RESPONSES_MODEL =
  OPENAI_MODEL_MAP.get(DEFAULT_OPENAI_RESPONSES_MODEL_ID) || OPENAI_MODELS[0];

export const OPENAI_REASONING_EFFORTS: readonly OpenAiReasoningEffort[] = ALL_REASONING_EFFORTS;

export const isSupportedOpenAiResponsesModel = (modelId: unknown): modelId is string => {
  if (typeof modelId !== "string") {
    return false;
  }

  const capability = OPENAI_MODEL_MAP.get(modelId);
  return Boolean(capability && capability.supportedApis.includes("responses"));
};

export const sanitizeOpenAiResponsesModelId = (rawValue: unknown, fallback: string): string => {
  const value = migrateRetiredOpenAiModelId(rawValue);
  if (isSupportedOpenAiResponsesModel(value)) {
    return value;
  }

  if (isSupportedOpenAiResponsesModel(fallback)) {
    return fallback;
  }

  return DEFAULT_OPENAI_RESPONSES_MODEL.id;
};

export const getOpenAiModelCapabilities = (modelId: string): OpenAiModelCapabilities => {
  const capability = OPENAI_MODEL_MAP.get(modelId);
  if (capability) {
    return capability;
  }

  return DEFAULT_OPENAI_RESPONSES_MODEL;
};

export const resolveOpenAiReasoningEffortForModel = (
  modelId: string,
  requestedEffort: OpenAiReasoningEffort,
): OpenAiReasoningEffort | null => {
  const capability = getOpenAiModelCapabilities(modelId);
  if (!capability.supportsReasoning) {
    return null;
  }

  if (capability.supportedReasoningEfforts.includes(requestedEffort)) {
    return requestedEffort;
  }

  return (
    capability.defaultReasoningEffort ||
    capability.supportedReasoningEfforts[0] ||
    null
  );
};

export const doesOpenAiModelSupportTemperature = (
  modelId: string,
  reasoningEffort: OpenAiReasoningEffort,
): boolean => {
  const capability = getOpenAiModelCapabilities(modelId);
  if (capability.temperatureSupport === "always") {
    return true;
  }

  if (capability.temperatureSupport === "never") {
    return false;
  }

  return reasoningEffort === "none";
};

export const doesOpenAiModelSupportMaxOutputTokens = (modelId: string): boolean =>
  getOpenAiModelCapabilities(modelId).supportsMaxOutputTokens;
