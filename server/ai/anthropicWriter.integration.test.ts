import assert from "node:assert/strict";
import test from "node:test";
import {
  AnthropicWriter,
  type AnthropicFetchLike,
} from "./anthropicWriter.ts";
import { assessAnalysisConfidence } from "./contextRetrievalStrategy.ts";
import {
  WRITER_REGRESSION_FIXTURES,
  buildAnthropicStreamEvents,
  type FixtureToolCall,
  type WriterRegressionFixture,
} from "./test-fixtures/writerRegressionFixtures.ts";

const defaultAnthropicConfig = {
  summaryModel: "claude-haiku-5-5",
  analysisModel: "claude-sonnet-5-5",
  refineModel: "claude-haiku-5-5",
  fallbackModel: "claude-haiku-5-5",
  temperature: 0.2,
  maxOutputTokens: 900,
  requestTimeoutMs: 20_000,
  configVersion: 3,
  maxRetries: 1,
};

const createStreamResponse = (events: Array<Record<string, unknown>>): Response => {
  const body = events
    .map((event) => `event: ${String(event.type || "message")}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
};

const createJsonResponse = (body: Record<string, unknown>): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const createErrorResponse = (status: number, message: string): Response =>
  new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json" },
  });

const hasWorkItemMutation = (toolCalls: FixtureToolCall[]): boolean =>
  toolCalls.some(
    (call) => call.name === "createWorkItem" || call.name === "updateWorkItem",
  );

const assertToolCallShape = (fixtureId: string, toolCalls: FixtureToolCall[]): void => {
  for (const call of toolCalls) {
    assert.equal(typeof call.name, "string", `${fixtureId}: tool call name must be a string.`);
    assert.ok(call.name.length > 0, `${fixtureId}: tool call name must not be empty.`);
    assert.equal(
      typeof call.args,
      "object",
      `${fixtureId}: tool call arguments must be object-shaped.`,
    );
    assert.equal(Array.isArray(call.args), false, `${fixtureId}: tool call arguments must not be arrays.`);
  }
};

const assertQualityRubric = (
  fixture: WriterRegressionFixture,
  toolCalls: FixtureToolCall[],
): void => {
  assert.ok(
    toolCalls.length >= fixture.qualityRubric.minToolCalls,
    `${fixture.id}: expected at least ${fixture.qualityRubric.minToolCalls} tool calls, got ${toolCalls.length}.`,
  );
  assert.ok(
    toolCalls.length <= fixture.qualityRubric.maxToolCalls,
    `${fixture.id}: expected at most ${fixture.qualityRubric.maxToolCalls} tool calls, got ${toolCalls.length}.`,
  );
  if (fixture.qualityRubric.requireWorkItemMutation) {
    assert.equal(
      hasWorkItemMutation(toolCalls),
      true,
      `${fixture.id}: expected at least one create/update work-item call.`,
    );
  }

  const confidence = assessAnalysisConfidence(toolCalls, fixture.transcript);
  assert.ok(
    confidence.score >= fixture.qualityRubric.minConfidenceScore,
    `${fixture.id}: confidence ${confidence.score} below rubric minimum ${fixture.qualityRubric.minConfidenceScore}.`,
  );
};

test("AnthropicWriter analyze: regression fixtures preserve tool-call structure and quality rubric", async () => {
  const modelSelections: string[] = [];

  for (const fixture of WRITER_REGRESSION_FIXTURES) {
    const fetchImpl: AnthropicFetchLike = async (_url, init) => {
      const payload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      modelSelections.push(String(payload.model || ""));
      return createStreamResponse(buildAnthropicStreamEvents(fixture.expectedToolCalls));
    };

    const writer = new AnthropicWriter("test-api-key", {
      fetchImpl,
      sleep: async () => undefined,
      random: () => 0,
    });

    const toolCalls = await writer.analyzeMeetingTranscript(
      fixture.transcript,
      fixture.projectContext,
      fixture.contextSources,
      defaultAnthropicConfig,
    );

    assert.deepEqual(toolCalls, fixture.expectedToolCalls);
    assertToolCallShape(fixture.id, toolCalls);
    assertQualityRubric(fixture, toolCalls);
  }

  assert.equal(modelSelections.length, WRITER_REGRESSION_FIXTURES.length);
  assert.ok(modelSelections.every((model) => model === "claude-sonnet-5-5"));
});

test("AnthropicWriter analyze: transient failure retries/fallback uses fallback model", async () => {
  const fixture = WRITER_REGRESSION_FIXTURES[0];
  const modelSelections: string[] = [];
  let requestCount = 0;

  const fetchImpl: AnthropicFetchLike = async (_url, init) => {
    requestCount += 1;
    const payload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    modelSelections.push(String(payload.model || ""));

    if (requestCount === 1) {
      return createErrorResponse(429, "rate limited");
    }

    return createStreamResponse(buildAnthropicStreamEvents(fixture.expectedToolCalls));
  };

  const writer = new AnthropicWriter("test-api-key", {
    fetchImpl,
    sleep: async () => undefined,
    random: () => 0,
  });

  const toolCalls = await writer.analyzeMeetingTranscript(
    fixture.transcript,
    fixture.projectContext,
    fixture.contextSources,
    {
      ...defaultAnthropicConfig,
      maxRetries: 0,
    },
  );

  assert.deepEqual(modelSelections, ["claude-sonnet-5-5", "claude-haiku-5-5"]);
  assert.deepEqual(toolCalls, fixture.expectedToolCalls);
});

test("AnthropicWriter analyze: timeout on primary model falls back cleanly", async () => {
  const fixture = WRITER_REGRESSION_FIXTURES[1];
  const modelSelections: string[] = [];
  let requestCount = 0;

  const fetchImpl: AnthropicFetchLike = async (_url, init) => {
    requestCount += 1;
    const payload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    modelSelections.push(String(payload.model || ""));

    if (requestCount === 1) {
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("Expected abort signal for timeout scenario."));
          return;
        }

        if (signal.aborted) {
          reject(new DOMException("Request aborted.", "AbortError"));
          return;
        }

        signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Request aborted.", "AbortError"));
          },
          { once: true },
        );
      });
    }

    return createStreamResponse(buildAnthropicStreamEvents(fixture.expectedToolCalls));
  };

  const writer = new AnthropicWriter("test-api-key", {
    fetchImpl,
    sleep: async () => undefined,
    random: () => 0,
  });

  const toolCalls = await writer.analyzeMeetingTranscript(
    fixture.transcript,
    fixture.projectContext,
    fixture.contextSources,
    {
      ...defaultAnthropicConfig,
      requestTimeoutMs: 5,
      maxRetries: 0,
    },
  );

  assert.deepEqual(modelSelections, ["claude-sonnet-5-5", "claude-haiku-5-5"]);
  assert.deepEqual(toolCalls, fixture.expectedToolCalls);
});

test("AnthropicWriter analyze: invalid tool arguments are dropped by schema validator", async () => {
  const invalidEvents = [
    {
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "tool_use",
        id: "toolu_bad_1",
        name: "createWorkItem",
      },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: {
        type: "input_json_delta",
        partial_json:
          "{\"type\":\"TASK\",\"description\":\"Missing title should fail validation.\"}",
      },
    },
    {
      type: "content_block_stop",
      index: 0,
    },
    {
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "tool_use",
        id: "toolu_ok_1",
        name: "setVisualMode",
        input: { enableBlur: true },
      },
    },
    {
      type: "content_block_stop",
      index: 1,
    },
    {
      type: "message_delta",
      delta: {
        stop_reason: "tool_use",
      },
    },
  ] satisfies Array<Record<string, unknown>>;

  const fetchImpl: AnthropicFetchLike = async () => createStreamResponse(invalidEvents);

  const writer = new AnthropicWriter("test-api-key", {
    fetchImpl,
    sleep: async () => undefined,
    random: () => 0,
  });

  const toolCalls = await writer.analyzeMeetingTranscript(
    "toggle blur and create a placeholder task",
    "",
    [],
    defaultAnthropicConfig,
  );

  assert.deepEqual(toolCalls, [{ name: "setVisualMode", args: { enableBlur: true } }]);
});

test("AnthropicWriter analyze: truncated stream is reported, not silently dropped", async () => {
  const modelSelections: string[] = [];
  const streamFlags: boolean[] = [];
  let requestCount = 0;

  const fetchImpl: AnthropicFetchLike = async (_url, init) => {
    requestCount += 1;
    const payload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    modelSelections.push(String(payload.model || ""));
    streamFlags.push(Boolean(payload.stream));

    if (requestCount === 1) {
      return createStreamResponse([
        {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "toolu_truncated_1",
            name: "createWorkItem",
          },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "input_json_delta",
            partial_json: "{\"type\":\"TASK\",\"title\":\"Truncated payload",
          },
        },
        {
          type: "message_delta",
          delta: {
            stop_reason: "max_tokens",
          },
        },
      ]);
    }

    return createJsonResponse({
      content: [
        {
          type: "tool_use",
          id: "toolu_recovery_1",
          name: "createWorkItem",
          input: {
            type: "TASK",
            title: "Recovered call",
            description: "Retry without stream recovered a valid tool payload.",
          },
        },
      ],
      stop_reason: "tool_use",
    });
  };

  const writer = new AnthropicWriter("test-api-key", {
    fetchImpl,
    sleep: async () => undefined,
    random: () => 0,
  });

  const result = await writer.analyzeMeetingTranscriptDetailed(
    "create a follow-up task for cleanup",
    "",
    [],
    defaultAnthropicConfig,
  );

  // One streamed request; the cut-off is surfaced so the caller can split and retry.
  assert.deepEqual(modelSelections, ["claude-sonnet-5-5"]);
  assert.deepEqual(streamFlags, [true]);
  assert.equal(result.truncated, true);
  assert.equal(result.droppedInvalidCalls, 1);
  assert.deepEqual(result.calls, []);
});

test("AnthropicWriter analyze: saved pre-v2 config with the old 900-token cap is upgraded", async () => {
  const maxTokens: number[] = [];
  const fetchImpl: AnthropicFetchLike = async (_url, init) => {
    const payload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    maxTokens.push(Number(payload.max_tokens));
    return createStreamResponse([{ type: "message_delta", delta: { stop_reason: "end_turn" } }]);
  };
  const writer = new AnthropicWriter("test-api-key", { fetchImpl, sleep: async () => undefined, random: () => 0 });
  const { configVersion: _ignored, ...legacyConfig } = defaultAnthropicConfig;
  await writer.analyzeMeetingTranscript("we need a login page", "", [], legacyConfig);
  assert.deepEqual(maxTokens, [128_000]);
});

test("AnthropicWriter analyze: decomposition follow-up pass expands epic into feature/story when missing", async () => {
  let requestCount = 0;

  const fetchImpl: AnthropicFetchLike = async () => {
    requestCount += 1;

    if (requestCount === 1) {
      return createStreamResponse(
        buildAnthropicStreamEvents([
          {
            name: "createWorkItem",
            args: {
              type: "EPIC",
              title: "Improve onboarding flow",
              description: "Create a modern onboarding workflow for first-time users.",
              criteria: [
                {
                  text: "Given onboarding is available, when a new user signs in, then onboarding can be completed in UI.",
                  met: false,
                },
              ],
              tempId: "E1",
            },
          },
        ]),
      );
    }

    return createStreamResponse(
      buildAnthropicStreamEvents([
        {
          name: "createWorkItem",
          args: {
            type: "FEATURE",
            title: "Onboarding step orchestration",
            description: "Define and persist a deterministic step sequence for onboarding.",
            criteria: [
              {
                text: "Given onboarding step state exists, when user progresses, then next step is resolved and persisted.",
                met: false,
              },
            ],
            tempId: "F1",
            parentTempId: "E1",
          },
        },
        {
          name: "createWorkItem",
          args: {
            type: "STORY",
            title: "Complete profile basics in onboarding",
            description:
              "As a new user, I can submit profile basics in the onboarding UI and see my saved profile reflected immediately.",
            criteria: [
              {
                text: "Given onboarding is active, when user submits profile basics, then API validates and persists data and UI reflects saved state.",
                met: false,
              },
            ],
            tempId: "S1",
            parentTempId: "F1",
          },
        },
      ]),
    );
  };

  const writer = new AnthropicWriter("test-api-key", {
    fetchImpl,
    sleep: async () => undefined,
    random: () => 0,
  });

  const toolCalls = await writer.analyzeMeetingTranscript(
    "We need to improve onboarding for new users and break it into implementation slices.",
    "",
    [],
    defaultAnthropicConfig,
  );

  const createTypes = toolCalls
    .filter((call) => call.name === "createWorkItem")
    .map((call) => String(call.args.type || "").toUpperCase());

  assert.equal(requestCount, 2);
  assert.ok(createTypes.includes("EPIC"));
  assert.ok(createTypes.includes("FEATURE"));
  assert.ok(createTypes.includes("STORY"));
});

test("AnthropicWriter: temperature only goes to models that accept it; max_tokens respects the model ceiling", async () => {
  const payloads: Array<Record<string, unknown>> = [];
  const fetchImpl: AnthropicFetchLike = async (_url, init) => {
    payloads.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
    return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const writer = new AnthropicWriter("test-api-key", { fetchImpl, sleep: async () => undefined, random: () => 0 });
  const base = { ...defaultAnthropicConfig, maxOutputTokens: 128_000 };
  await writer.summarizeTranscript("t", { ...base, summaryModel: "claude-haiku-5-5" });
  await writer.summarizeTranscript("t", { ...base, summaryModel: "claude-sonnet-4-6" });
  await writer.summarizeTranscript("t", { ...base, summaryModel: "claude-haiku-4-5-20251001" });

  assert.equal("temperature" in payloads[0], false);
  assert.equal(payloads[0].max_tokens, 128_000);
  assert.equal(payloads[1].temperature, 0.2);
  assert.equal(payloads[1].max_tokens, 128_000);
  assert.equal(payloads[2].temperature, 0.2);
  assert.equal(payloads[2].max_tokens, 64_000);
});

test("AnthropicWriter analyze: a refusal is reported as an error, not an empty result", async () => {
  const fetchImpl: AnthropicFetchLike = async () =>
    createStreamResponse([
      { type: "message_start", message: { id: "m1" } },
      { type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber" } } },
    ]);
  const writer = new AnthropicWriter("test-api-key", { fetchImpl, sleep: async () => undefined, random: () => 0 });
  await assert.rejects(
    writer.analyzeMeetingTranscript("we need a login page", "", [], { ...defaultAnthropicConfig, fallbackModel: "claude-sonnet-5-5" }),
    /declined this request.*category cyber/,
  );
});
