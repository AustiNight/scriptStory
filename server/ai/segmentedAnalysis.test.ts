import test from "node:test";
import assert from "node:assert/strict";
import {
  splitSegmentInHalf,
  splitTranscriptIntoSegments,
  buildWorkItemDedupKey,
} from "./transcriptSegments.ts";
import {
  analyzeTranscriptInSegments,
  analyzeWithProviderInSegments,
  type AnalysisPassResult,
} from "./segmentedAnalysis.ts";
import type { NormalizedToolCall } from "./toolCallContracts.ts";

/** A long meeting: `topics` distinct requirements, each spoken over several lines. */
const buildLongTranscript = (topics: number): string => {
  const lines: string[] = [];
  for (let index = 0; index < topics; index += 1) {
    lines.push(`Speaker 0: Next item is topic-${index}. We need the topic-${index} feature for customers.`);
    lines.push(`Speaker 1: Engineering says topic-${index} needs an API, a database table and a settings screen.`);
    lines.push(`Speaker 2: Design wants topic-${index} to show validation errors inline and respect permissions.`);
    lines.push(`Speaker 0: Agreed, topic-${index} goes in this quarter. Let's move on to the next one.`);
  }
  return lines.join("\n");
};

const topicsIn = (segment: string): string[] =>
  Array.from(new Set(segment.match(/topic-\d+/g) || []));

/** Fake model: one EPIC + STORY per topic mentioned in the segment. */
const fakeAnalyze = (options: { maxCallsPerReply?: number } = {}) => {
  const seenSegments: string[] = [];
  const seenContexts: string[] = [];
  const analyze = async (segment: string, context: string): Promise<AnalysisPassResult> => {
    seenSegments.push(segment);
    seenContexts.push(context);
    const calls: NormalizedToolCall[] = [];
    for (const topic of topicsIn(segment)) {
      calls.push({ name: "createWorkItem", args: { type: "EPIC", title: `Build ${topic}`, description: "d", tempId: `epic-${topic}` } });
      calls.push({ name: "createWorkItem", args: { type: "STORY", title: `${topic} settings screen`, description: "d", parentTempId: `epic-${topic}` } });
    }
    const limit = options.maxCallsPerReply ?? Number.POSITIVE_INFINITY;
    if (calls.length > limit) {
      // Simulates hitting max_tokens: only complete calls before the cut-off survive.
      return { calls: calls.slice(0, limit), truncated: true, droppedInvalidCalls: 1 };
    }
    return { calls, truncated: false, droppedInvalidCalls: 0 };
  };
  return { analyze, seenSegments, seenContexts };
};

test("splitTranscriptIntoSegments keeps every line and respects the size limit", () => {
  const transcript = buildLongTranscript(120);
  const segments = splitTranscriptIntoSegments(transcript, 4_000);
  assert.ok(segments.length > 5, `expected many segments, got ${segments.length}`);
  for (const segment of segments) {
    assert.ok(segment.length <= 4_000, `segment too long: ${segment.length}`);
  }
  assert.equal(segments.join("\n"), transcript);
});

test("splitTranscriptIntoSegments splits a single huge line without losing words", () => {
  const sentence = "We need the export feature to handle large files. ";
  const transcript = sentence.repeat(2_000).trim();
  const segments = splitTranscriptIntoSegments(transcript, 3_000);
  assert.ok(segments.length > 10);
  for (const segment of segments) {
    assert.ok(segment.length <= 3_000);
  }
  const words = (value: string) => value.split(/\s+/).filter(Boolean);
  assert.deepEqual(words(segments.join(" ")), words(transcript));
});

test("short transcripts stay in one segment; empty gives none", () => {
  assert.deepEqual(splitTranscriptIntoSegments("Alice: add a login page."), ["Alice: add a login page."]);
  assert.deepEqual(splitTranscriptIntoSegments("   \n  "), []);
});

test("splitSegmentInHalf returns two halves covering the segment, or null when too short", () => {
  const segment = buildLongTranscript(20);
  const halves = splitSegmentInHalf(segment);
  assert.ok(halves);
  assert.equal(`${halves[0]}\n${halves[1]}`, segment);
  assert.equal(splitSegmentInHalf("tiny"), null);
});

test("long transcript: every topic becomes an item across segments (no truncation)", async () => {
  const transcript = buildLongTranscript(60); // ~16k chars
  const model = fakeAnalyze();
  const { toolCalls, report } = await analyzeTranscriptInSegments({
    transcript,
    projectContext: "",
    analyzeSegment: model.analyze,
    maxSegmentChars: 3_000,
  });
  assert.ok(report.segmentCount >= 5);
  const creates = toolCalls.filter((call) => call.name === "createWorkItem");
  const epics = creates.filter((call) => call.args.type === "EPIC");
  // A topic split across a segment boundary is seen twice; duplicates are merged.
  assert.equal(epics.length, 60);
  assert.equal(creates.length, 120);
  assert.equal(report.itemsCreated, 120);
  assert.equal(report.warnings.length, 0);
});

test("tempIds are namespaced per call and children keep pointing at their own parent", async () => {
  const transcript = buildLongTranscript(8);
  const model = fakeAnalyze();
  const { toolCalls } = await analyzeTranscriptInSegments({
    transcript,
    projectContext: "",
    analyzeSegment: model.analyze,
    maxSegmentChars: 600,
  });
  const epicIdByTopic = new Map<string, string>();
  for (const call of toolCalls) {
    if (call.args.type === "EPIC") {
      epicIdByTopic.set(String(call.args.title).replace("Build ", ""), String(call.args.tempId));
    }
  }
  const allTempIds = toolCalls.map((call) => call.args.tempId);
  assert.equal(new Set(allTempIds).size, allTempIds.length, "tempIds must be unique across segments");
  for (const call of toolCalls) {
    if (call.args.type === "STORY") {
      const topic = String(call.args.title).split(" ")[0];
      assert.equal(call.args.parentTempId, epicIdByTopic.get(topic), `wrong parent for ${call.args.title}`);
    }
  }
});

test("items from earlier segments are passed to later segments as context", async () => {
  const transcript = buildLongTranscript(10);
  const model = fakeAnalyze();
  await analyzeTranscriptInSegments({
    transcript,
    projectContext: "ID:abc Type:EPIC Title:\"Existing\"",
    analyzeSegment: model.analyze,
    maxSegmentChars: 800,
  });
  assert.ok(model.seenContexts.length > 1);
  assert.equal(model.seenContexts[0], "ID:abc Type:EPIC Title:\"Existing\"");
  const last = model.seenContexts[model.seenContexts.length - 1];
  assert.match(last, /ID:abc/);
  assert.match(last, /ITEMS ALREADY CREATED EARLIER/);
  assert.match(last, /Build topic-0/);
});

test("a reply that hits the output limit is split and re-analysed until complete", async () => {
  const transcript = buildLongTranscript(24);
  const model = fakeAnalyze({ maxCallsPerReply: 12 }); // at most 6 topics fit per reply
  const { toolCalls, report } = await analyzeTranscriptInSegments({
    transcript,
    projectContext: "",
    analyzeSegment: model.analyze,
    maxSegmentChars: 50_000, // one big segment, forcing the split-and-retry path
  });
  assert.equal(report.segmentCount, 1);
  assert.ok(report.splitRetries >= 2, `expected split retries, got ${report.splitRetries}`);
  const epics = toolCalls.filter((call) => call.args.type === "EPIC");
  assert.equal(epics.length, 24, "every topic must survive the cut-off");
  assert.equal(report.truncatedSegments, 0);
  assert.equal(report.warnings.length, 0);
});

test("a cut-off that cannot be split further is kept and reported visibly", async () => {
  const transcript = "Speaker 0: topic-1 topic-2 topic-3 topic-4.";
  const model = fakeAnalyze({ maxCallsPerReply: 3 });
  const { toolCalls, report } = await analyzeTranscriptInSegments({
    transcript,
    projectContext: "",
    analyzeSegment: model.analyze,
  });
  assert.equal(toolCalls.length, 3, "complete calls before the cut-off are kept");
  assert.equal(report.truncatedSegments, 1);
  assert.ok(report.warnings.some((warning) => warning.kind === "output_truncated"));
  assert.ok(report.warnings.some((warning) => warning.kind === "invalid_tool_calls"));
  assert.equal(report.droppedInvalidCalls, 1);
});

test("duplicate creates across segments are merged and counted", async () => {
  const replies: NormalizedToolCall[][] = [
    [{ name: "createWorkItem", args: { type: "STORY", title: "Export invoices as PDF", description: "a", tempId: "s1" } }],
    [
      { name: "createWorkItem", args: { type: "story", title: "Export invoices as PDF!", description: "b", tempId: "x" } },
      { name: "createWorkItem", args: { type: "TASK", title: "Add PDF font", description: "c", parentTempId: "x" } },
    ],
  ];
  let index = 0;
  const { toolCalls, report } = await analyzeTranscriptInSegments({
    transcript: `${"line one about invoices ".repeat(8)}\n${"line two about invoices ".repeat(8)}`,
    projectContext: "",
    maxSegmentChars: 200,
    analyzeSegment: async () => ({ calls: replies[index++] ?? [], truncated: false, droppedInvalidCalls: 0 }),
  });
  assert.equal(report.duplicatesMerged, 1);
  assert.equal(toolCalls.length, 2);
  const task = toolCalls.find((call) => call.args.type === "TASK");
  assert.equal(task?.args.parentTempId, toolCalls[0].args.tempId, "child re-pointed at the kept duplicate");
});

test("analyzeWithProviderInSegments falls back to plain providers", async () => {
  const plainProvider = {
    analyzeMeetingTranscript: async (segment: string) =>
      topicsIn(segment).map((topic) => ({
        name: "createWorkItem" as const,
        args: { type: "TASK", title: topic, description: "d" },
      })),
  };
  const { toolCalls, report } = await analyzeWithProviderInSegments(
    plainProvider,
    buildLongTranscript(30),
    "",
    [],
    undefined,
    2_000,
  );
  assert.equal(toolCalls.length, 30);
  assert.ok(report.segmentCount > 1);
});

test("dedup keys ignore case and punctuation", () => {
  assert.equal(buildWorkItemDedupKey("story", "Export: invoices!"), buildWorkItemDedupKey("STORY", "export invoices"));
  assert.notEqual(buildWorkItemDedupKey("TASK", "Export invoices"), buildWorkItemDedupKey("STORY", "Export invoices"));
});
