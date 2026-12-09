import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_WRITER_PROVIDER_RUNTIME_CONFIG,
  listRetiredModelReplacements,
  sanitizeWriterProviderRuntimeConfig,
} from "../../config/providerRuntimeConfig.ts";
import {
  OPENAI_RESPONSES_MODEL_OPTIONS,
  RETIRED_OPENAI_MODEL_SUCCESSORS,
  getOpenAiModelCapabilities,
} from "../../config/openAiModelCatalog.ts";

const RETIRED_OPENAI = ["gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-5.2-codex"];

test("retired OpenAI ids are not offered in the picker or used as defaults", () => {
  const offered = OPENAI_RESPONSES_MODEL_OPTIONS.map((option) => option.id);
  for (const id of RETIRED_OPENAI) {
    assert.ok(!offered.includes(id), `${id} still offered`);
  }
  const openai = DEFAULT_WRITER_PROVIDER_RUNTIME_CONFIG.openai;
  for (const model of [openai.summaryModel, openai.analysisModel, openai.refineModel, openai.fallbackModel]) {
    assert.ok(offered.includes(model), `default ${model} not in catalog`);
  }
});

test("every retired OpenAI id maps to a model in the catalog", () => {
  const offered = new Set(OPENAI_RESPONSES_MODEL_OPTIONS.map((option) => option.id));
  for (const [from, to] of Object.entries(RETIRED_OPENAI_MODEL_SUCCESSORS)) {
    assert.ok(offered.has(to), `${from} -> ${to} is not in the catalog`);
  }
});

test("saved settings holding retired ids load as their successors and are listed", () => {
  const saved = {
    openai: { summaryModel: "gpt-5-mini", analysisModel: "gpt-5", refineModel: "gpt-4.1-nano", fallbackModel: "gpt-6-luna" },
    anthropic: {
      summaryModel: "claude-3-5-haiku-latest",
      analysisModel: "claude-3-5-sonnet-latest",
      refineModel: "claude-haiku-4-5-20251001",
      fallbackModel: "claude-3-5-haiku-latest",
    },
  };
  const config = sanitizeWriterProviderRuntimeConfig(saved);
  assert.equal(config.openai.summaryModel, "gpt-6.1-terra");
  assert.equal(config.openai.analysisModel, "gpt-6.2-sol");
  assert.equal(config.openai.refineModel, "gpt-5.6-luna");
  assert.equal(config.openai.fallbackModel, "gpt-6-luna");
  assert.equal(config.anthropic.summaryModel, "claude-haiku-5-5");
  assert.equal(config.anthropic.analysisModel, "claude-sonnet-5-5");
  // refineModel held the previous default (claude-haiku-4-5-20251001) in a pre-v3 config.
  assert.equal(config.anthropic.refineModel, "claude-haiku-5-5");

  const notes = listRetiredModelReplacements(saved);
  assert.equal(notes.length, 7);
  assert.deepEqual(notes[0], { provider: "openai", field: "summaryModel", from: "gpt-5-mini", to: "gpt-6.1-terra", reason: "retired" });
  assert.deepEqual(notes.find((note) => note.field === "refineModel" && note.provider === "anthropic"), {
    provider: "anthropic", field: "refineModel", from: "claude-haiku-4-5-20251001", to: "claude-haiku-5-5", reason: "new-default",
  });
});

test("per-request (flat) provider config is checked too", () => {
  const notes = listRetiredModelReplacements({ analysisModel: "claude-3-5-sonnet-latest" });
  assert.deepEqual(notes, [
    { provider: "anthropic", field: "analysisModel", from: "claude-3-5-sonnet-latest", to: "claude-sonnet-5-5", reason: "retired" },
  ]);
  assert.deepEqual(listRetiredModelReplacements({ analysisModel: "claude-sonnet-4-6", configVersion: 3 }), []);
});

test("gpt-6.2-sol never gets temperature or effort none; gpt-6-luna allows both", () => {
  const sol = getOpenAiModelCapabilities("gpt-6.2-sol");
  assert.equal(sol.temperatureSupport, "never");
  assert.ok(!sol.supportedReasoningEfforts.includes("none"));
  const luna = getOpenAiModelCapabilities("gpt-6-luna");
  assert.equal(luna.temperatureSupport, "reasoning_none");
  assert.ok(luna.supportedReasoningEfforts.includes("none"));
  assert.ok(luna.supportedReasoningEfforts.includes("max"));
});

test("a live 4.x Anthropic model the user picked (v3 config) stays selected; old 64k default moves to 128k", () => {
  const picked = sanitizeWriterProviderRuntimeConfig({
    anthropic: { summaryModel: "claude-haiku-4-5-20251001", analysisModel: "claude-opus-4-8", refineModel: "claude-sonnet-4-6", fallbackModel: "claude-haiku-5-5", maxOutputTokens: 64_000, configVersion: 3 },
  });
  assert.equal(picked.anthropic.summaryModel, "claude-haiku-4-5-20251001");
  assert.equal(picked.anthropic.analysisModel, "claude-opus-4-8");
  assert.equal(picked.anthropic.refineModel, "claude-sonnet-4-6");
  assert.equal(picked.anthropic.maxOutputTokens, 64_000);

  const legacy = sanitizeWriterProviderRuntimeConfig({ anthropic: { maxOutputTokens: 64_000, configVersion: 2 } });
  assert.equal(legacy.anthropic.maxOutputTokens, 128_000);
  assert.equal(legacy.anthropic.analysisModel, "claude-sonnet-5-5");
});

test("temperature support is decided per Anthropic model", async () => {
  const { anthropicModelAcceptsTemperature, anthropicModelMaxOutputTokens } = await import("../../config/providerRuntimeConfig.ts");
  for (const id of ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-opus-4-8", "claude-fable-5-2"]) {
    assert.equal(anthropicModelAcceptsTemperature(id), false, id);
  }
  for (const id of ["claude-haiku-4-5-20251001", "claude-sonnet-4-6", "claude-opus-4-6"]) {
    assert.equal(anthropicModelAcceptsTemperature(id), true, id);
  }
  assert.equal(anthropicModelMaxOutputTokens("claude-haiku-4-5-20251001"), 64_000);
  assert.equal(anthropicModelMaxOutputTokens("claude-sonnet-5-5"), 128_000);
});
