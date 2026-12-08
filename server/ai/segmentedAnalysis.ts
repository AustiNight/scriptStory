/**
 * Runs backlog analysis over a transcript one segment at a time and merges
 * the results, so long meetings are never cut short.
 *
 * - The transcript is split into segments (no text is dropped).
 * - Each segment gets its own model call with full output room.
 * - If a call still stops at the output limit, the segment is split in half
 *   and both halves are re-analysed. If a segment cannot be split further,
 *   the complete items are kept and the cut-off is reported in `report`.
 * - Items created by earlier segments are passed to later ones as context,
 *   tempIds are namespaced per call, and duplicate creates are merged.
 *
 * Nothing is dropped silently: every truncation, split, merged duplicate and
 * invalid tool call is counted in the returned report for the UI to show.
 */
import type { NormalizedToolCall } from "./toolCallContracts.ts";
import {
  DEFAULT_SEGMENT_MAX_CHARS,
  buildWorkItemDedupKey,
  splitSegmentInHalf,
  splitTranscriptIntoSegments,
} from "./transcriptSegments.ts";

export interface AnalysisPassResult {
  calls: NormalizedToolCall[];
  /** The model stopped because it hit max_tokens. */
  truncated: boolean;
  /** Tool calls the model emitted that failed validation (incl. a cut-off last call). */
  droppedInvalidCalls: number;
  /** Human-readable notes about anything else that went wrong in the pass. */
  notes?: string[];
}

export type AnalyzeSegmentFn = (
  segment: string,
  projectContext: string,
) => Promise<AnalysisPassResult>;

export interface AnalysisWarning {
  kind: "output_truncated" | "invalid_tool_calls" | "pass_note";
  segment: string;
  message: string;
}

export interface AnalysisReport {
  segmentCount: number;
  callsMade: number;
  splitRetries: number;
  duplicatesMerged: number;
  droppedInvalidCalls: number;
  truncatedSegments: number;
  itemsCreated: number;
  itemsUpdated: number;
  warnings: AnalysisWarning[];
}

export interface SegmentedAnalysisOptions {
  transcript: string;
  projectContext: string;
  analyzeSegment: AnalyzeSegmentFn;
  maxSegmentChars?: number;
}

const readString = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

interface CreatedItemRef {
  tempId: string;
  type: string;
  title: string;
}

const buildRunContext = (projectContext: string, created: CreatedItemRef[]): string => {
  if (created.length === 0) {
    return projectContext;
  }
  const lines = created.map(
    (item) => `tempId:${item.tempId} Type:${item.type} Title:"${item.title}"`,
  );
  return [
    projectContext || "",
    "",
    "ITEMS ALREADY CREATED EARLIER IN THIS SAME ANALYSIS (from previous parts of the transcript).",
    "Do not create these again. To attach new children to them, use parentTempId with the tempId shown.",
    "To change one of them, emit nothing for it unless the transcript adds genuinely new detail.",
    ...lines,
  ]
    .join("\n")
    .trim();
};

export const analyzeTranscriptInSegments = async (
  options: SegmentedAnalysisOptions,
): Promise<{ toolCalls: NormalizedToolCall[]; report: AnalysisReport }> => {
  const maxChars = options.maxSegmentChars ?? DEFAULT_SEGMENT_MAX_CHARS;
  const segments = splitTranscriptIntoSegments(options.transcript, maxChars);
  const report: AnalysisReport = {
    segmentCount: segments.length,
    callsMade: 0,
    splitRetries: 0,
    duplicatesMerged: 0,
    droppedInvalidCalls: 0,
    truncatedSegments: 0,
    itemsCreated: 0,
    itemsUpdated: 0,
    warnings: [],
  };

  const merged: NormalizedToolCall[] = [];
  const created: CreatedItemRef[] = [];
  const createdByKey = new Map<string, string>(); // dedup key -> namespaced tempId
  const seenGeneric = new Set<string>();
  let callCounter = 0;

  const absorb = (calls: NormalizedToolCall[]): void => {
    callCounter += 1;
    const prefix = `p${callCounter}-`;
    const localIds = new Set(
      calls
        .map((call) => (call.name === "createWorkItem" ? readString(call.args.tempId) : ""))
        .filter(Boolean),
    );
    const remap = new Map<string, string>();
    for (const id of localIds) {
      remap.set(id, `${prefix}${id}`);
    }

    const resolveRef = (ref: unknown): unknown => {
      const id = readString(ref);
      if (!id) {
        return ref;
      }
      return remap.get(id) ?? id;
    };

    for (const call of calls) {
      if (call.name !== "createWorkItem") {
        const key = JSON.stringify(call);
        if (seenGeneric.has(key)) {
          report.duplicatesMerged += 1;
          continue;
        }
        seenGeneric.add(key);
        if (call.name === "updateWorkItem") {
          report.itemsUpdated += 1;
        }
        merged.push(call);
        continue;
      }

      const args = { ...call.args };
      const localTempId = readString(args.tempId);
      const dedupKey = buildWorkItemDedupKey(args.type, args.title);
      const existingTempId = createdByKey.get(dedupKey);
      if (existingTempId) {
        report.duplicatesMerged += 1;
        if (localTempId) {
          remap.set(localTempId, existingTempId);
        }
        continue;
      }

      const namespacedId = localTempId ? remap.get(localTempId)! : `${prefix}auto${merged.length + 1}`;
      args.tempId = namespacedId;
      if (args.parentTempId !== undefined) {
        args.parentTempId = resolveRef(args.parentTempId);
      }
      if (Array.isArray(args.relatedTempIds)) {
        args.relatedTempIds = args.relatedTempIds.map((ref) => resolveRef(ref));
      }

      createdByKey.set(dedupKey, namespacedId);
      created.push({
        tempId: namespacedId,
        type: readString(args.type).toUpperCase(),
        title: readString(args.title),
      });
      report.itemsCreated += 1;
      merged.push({ ...call, args });
    }
  };

  const runSegment = async (segment: string, label: string): Promise<void> => {
    report.callsMade += 1;
    const result = await options.analyzeSegment(
      segment,
      buildRunContext(options.projectContext, created),
    );

    for (const note of result.notes || []) {
      report.warnings.push({ kind: "pass_note", segment: label, message: note });
    }

    if (result.truncated) {
      const halves = splitSegmentInHalf(segment);
      if (halves) {
        report.splitRetries += 1;
        await runSegment(halves[0], `${label}a`);
        await runSegment(halves[1], `${label}b`);
        return;
      }
      report.truncatedSegments += 1;
      report.warnings.push({
        kind: "output_truncated",
        segment: label,
        message: `Part ${label}: the AI reply hit its output limit even after splitting the transcript; items after the cut-off may be missing. Complete items were kept.`,
      });
    }

    if (result.droppedInvalidCalls > 0) {
      report.droppedInvalidCalls += result.droppedInvalidCalls;
      report.warnings.push({
        kind: "invalid_tool_calls",
        segment: label,
        message: `Part ${label}: ${result.droppedInvalidCalls} work item(s) from the AI were malformed and could not be added.`,
      });
    }

    absorb(result.calls);
  };

  for (let index = 0; index < segments.length; index += 1) {
    await runSegment(segments[index], String(index + 1));
  }

  return { toolCalls: merged, report };
};

/** Adapts a provider that only returns tool calls to the detailed pass shape. */
export const toPassResult = (calls: NormalizedToolCall[]): AnalysisPassResult => ({
  calls,
  truncated: false,
  droppedInvalidCalls: 0,
});

interface AnalysisCapableProvider<TSource> {
  analyzeMeetingTranscript(
    transcript: string,
    projectContext: string,
    contextSources: TSource[],
    providerConfig?: unknown,
  ): Promise<NormalizedToolCall[]>;
  analyzeMeetingTranscriptDetailed?: (
    transcript: string,
    projectContext: string,
    contextSources: TSource[],
    providerConfig?: unknown,
  ) => Promise<AnalysisPassResult>;
}

/** Segmented analysis using any writer provider (detailed results when it offers them). */
export const analyzeWithProviderInSegments = <TSource>(
  provider: AnalysisCapableProvider<TSource>,
  transcript: string,
  projectContext: string,
  contextSources: TSource[],
  providerConfig?: unknown,
  maxSegmentChars?: number,
): Promise<{ toolCalls: NormalizedToolCall[]; report: AnalysisReport }> =>
  analyzeTranscriptInSegments({
    transcript,
    projectContext,
    maxSegmentChars,
    analyzeSegment: async (segment, context) => {
      if (typeof provider.analyzeMeetingTranscriptDetailed === "function") {
        return provider.analyzeMeetingTranscriptDetailed(segment, context, contextSources, providerConfig);
      }
      return toPassResult(
        await provider.analyzeMeetingTranscript(segment, context, contextSources, providerConfig),
      );
    },
  });
