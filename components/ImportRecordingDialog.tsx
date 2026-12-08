import React, { useCallback, useEffect, useRef, useState } from "react";
import { RecordingSession, blobToBase64, type CapturedFrame } from "../services/recordingImport";
import { transcribeChunk, requestNotes, describeFrames } from "../services/recordingApi";
import {
  assignFramesToChapters,
  batchFrames,
  formatTimestamp,
  formatTurns,
  speakerLabel,
  stitchChunkTranscripts,
  wordsToTurns,
} from "../server/ai/recordingLogic";
import { estimateRecordingCost, claudeUsageCost, PRICES, PRICE_SOURCES, type RecordingCostEstimate } from "../server/ai/recordingCost";
import { NOVA3_CHUNK_OVERLAP_SECONDS, NOVA3_CHUNK_SECONDS } from "../server/ai/recordings";
import { buildBacklogParts, type FrameNote, type RecordingResult } from "../server/ai/recordingResult";

/** Frames per Claude call (requests with more than 20 images get a stricter size limit) and bytes per call. */
const FRAMES_PER_CALL = 20;
const FRAME_BYTES_PER_CALL = 24 * 1024 * 1024;

const INVITE_NOTICE =
  "This meeting will be recorded. The recording will be transcribed and summarized with AI services (Cloudflare Workers AI and Anthropic) to produce notes and backlog items; the recording itself is deleted after processing. Please tell the organizer if you do not agree.";

type Stage = "select" | "preparing" | "estimate" | "processing" | "review" | "error";

interface Props {
  onClose: () => void;
  onSendToBacklog: (parts: string[], label: string, result: RecordingResult) => Promise<void>;
  /** Keeps the transcript and notes (never the recording) in the meeting logs. */
  onSave: (result: RecordingResult) => void;
}

const usd = (value: number) => (value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`);

export const ImportRecordingDialog: React.FC<Props> = ({ onClose, onSendToBacklog, onSave }) => {
  const [stage, setStage] = useState<Stage>("select");
  const [file, setFile] = useState<File | null>(null);
  const [attested, setAttested] = useState(false);
  const [includeScreen, setIncludeScreen] = useState(true);
  const [progress, setProgress] = useState<string[]>([]);
  const [estimate, setEstimate] = useState<RecordingCostEstimate | null>(null);
  const [frameCount, setFrameCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RecordingResult | null>(null);
  const [sending, setSending] = useState(false);
  const [deletedNote, setDeletedNote] = useState<string | null>(null);
  const sessionRef = useRef<RecordingSession | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const releaseSource = useCallback((reason: string) => {
    if (sessionRef.current) {
      sessionRef.current.dispose();
      sessionRef.current = null;
    }
    setFile(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
    setDeletedNote(reason);
  }, []);

  // Never keep the recording past this dialog.
  useEffect(() => () => sessionRef.current?.dispose(), []);

  const setStep = (index: number, text: string) =>
    setProgress((prev) => {
      const next = [...prev];
      next[index] = text;
      return next;
    });

  const fail = (err: unknown) => {
    setError(err instanceof Error ? err.message : String(err));
    setStage("error");
    releaseSource("The recording, audio parts and captured frames were deleted from this tab after the failure.");
  };

  const prepare = async () => {
    if (!file || !attested) return;
    setStage("preparing");
    setProgress([]);
    setError(null);
    try {
      const session = new RecordingSession(file);
      sessionRef.current = session;
      setStep(0, "Reading the recording...");
      const info = await session.probe();
      setStep(0, `Recording: ${formatTimestamp(info.durationSeconds)} long, ${info.hasVideo ? (info.videoDecodable ? `video ${info.width}x${info.height}` : "video (this browser cannot decode its picture)") : "audio only"}.`);
      let frames: CapturedFrame[] = [];
      if (includeScreen && info.videoDecodable) {
        frames = await session.captureFrames((seconds, total, kept) =>
          setStep(1, `Capturing what was on screen: ${formatTimestamp(seconds)} of ${formatTimestamp(total)}, ${kept} frames kept`),
        );
        setStep(1, `Captured ${frames.length} on-screen frames (start + every screen change; repeats merged).${session.captureWarnings.length ? " " + session.captureWarnings.join(" ") : ""}`);
      } else if (includeScreen && info.hasVideo) {
        setStep(1, "On-screen capture skipped: this browser cannot decode the video picture of this file. Audio is still processed.");
      } else if (!includeScreen) {
        setStep(1, "On-screen capture is off.");
      }
      setFrameCount(frames.length);
      setStep(2, "Loading the audio tool (first time downloads ~31 MB)...");
      const chunks = await session.extractAudioChunks(NOVA3_CHUNK_SECONDS, NOVA3_CHUNK_OVERLAP_SECONDS, (done, total) =>
        setStep(2, `Extracting audio: part ${Math.min(done + 1, total)} of ${total}`),
      );
      setStep(2, `Audio ready: ${chunks.length} part${chunks.length === 1 ? "" : "s"} (${(chunks.reduce((s, c) => s + c.blob.size, 0) / 1e6).toFixed(1)} MB).`);
      setEstimate(estimateRecordingCost({ durationSeconds: info.durationSeconds, frames }));
      setStage("estimate");
    } catch (err) {
      fail(err);
    }
  };

  const process = async () => {
    const session = sessionRef.current;
    if (!session?.info) return;
    setStage("processing");
    setProgress([]);
    const warnings: string[] = [...session.captureWarnings];
    try {
      const info = session.info;
      const chunks = session.chunks;
      const chunkTranscripts = [];
      for (const chunk of chunks) {
        setStep(0, `Transcribing audio part ${chunk.index + 1} of ${chunks.length} (Workers AI Nova-3)...`);
        const label = `audio part ${chunk.index + 1} of ${chunks.length}`;
        let response;
        try {
          response = await transcribeChunk(chunk.blob, label);
        } catch (firstError) {
          // One retry: Workers AI occasionally times out (3046) on a busy node.
          const reason = firstError instanceof Error ? firstError.message : String(firstError);
          setStep(0, `Transcribing ${label} failed (${reason}); retrying once...`);
          warnings.push(`Transcribing ${label} needed a retry (${reason}).`);
          response = await transcribeChunk(chunk.blob, label);
        }
        chunkTranscripts.push({ chunkStart: chunk.start, words: response.words });
      }
      const stitched = stitchChunkTranscripts(chunkTranscripts);
      if (stitched.words.length === 0) throw new Error("No speech was found in the recording.");
      for (const boundary of stitched.unlinkedBoundaries) {
        warnings.push(`Speakers could not be matched across the join at ${formatTimestamp(chunks[boundary].start)}; labels after it may be new numbers for the same people.`);
      }
      const turns = wordsToTurns(stitched.words);
      setStep(0, `Transcribed ${stitched.words.length} words, ${stitched.speakers.length} speakers.`);

      setStep(1, "Writing chapters, summary and action items (Claude Opus 5.5)...");
      const transcript = formatTurns(turns);
      const notesResponse = await requestNotes(transcript, info.durationSeconds);
      const notes = notesResponse.notes;
      if (notesResponse.truncated) warnings.push("The notes reply hit Claude's output limit; some notes may be missing.");
      setStep(1, `Notes ready: ${notes.chapters.length} chapters, ${notes.action_items.length} action items.`);

      const frameNotes: FrameNote[] = [];
      const chapterScreenNotes: string[] = notes.chapters.map(() => "");
      const framesUsage = { input_tokens: 0, output_tokens: 0 };
      const frames = session.frames;
      if (frames.length > 0) {
        const ranges = notes.chapters.length > 0
          ? notes.chapters.map((c) => ({ start: c.start_seconds, end: c.end_seconds }))
          : [{ start: 0, end: info.durationSeconds }];
        const groups: CapturedFrame[][] = assignFramesToChapters<CapturedFrame>(frames, ranges);
        const plan = groups.flatMap((group, chapterIndex) =>
          batchFrames<CapturedFrame>(group, FRAMES_PER_CALL, FRAME_BYTES_PER_CALL).map((batch) => ({ chapterIndex, batch })),
        );
        let described = 0;
        for (let i = 0; i < plan.length; i += 1) {
          const { chapterIndex, batch } = plan[i];
          const chapter = notes.chapters[chapterIndex];
          setStep(2, `Reading on-screen content: call ${i + 1} of ${plan.length} (${described} of ${frames.length} frames done)...`);
          const payloadFrames = [];
          for (const frame of batch) {
            payloadFrames.push({ id: frame.id, time: frame.time, alsoShownAt: frame.alsoShownAt, jpegBase64: await blobToBase64(frame.blob) });
          }
          const range = ranges[chapterIndex];
          const response = await describeFrames(
            { chapterTitle: chapter?.title || "Meeting", transcript: formatTurns(turns, {}, range), frames: payloadFrames },
            `Reading on-screen content (call ${i + 1} of ${plan.length})`,
          );
          framesUsage.input_tokens += response.usage.input_tokens;
          framesUsage.output_tokens += response.usage.output_tokens;
          if (response.truncated) warnings.push(`A screen-description reply for "${chapter?.title}" hit Claude's output limit.`);
          const byId = new Map(response.descriptions.frames.map((f) => [f.frame_id, f]));
          for (const frame of batch) {
            const description = byId.get(frame.id);
            if (!description) warnings.push(`No description came back for the frame at ${formatTimestamp(frame.time)}.`);
            frameNotes.push({
              id: frame.id,
              time: frame.time,
              alsoShownAt: frame.alsoShownAt,
              description: description?.description || "(no description returned)",
              visibleText: description?.visible_text || "",
              chapterIndex,
            });
          }
          const notesText = response.descriptions.chapter_screen_notes?.trim();
          if (notesText) chapterScreenNotes[chapterIndex] = [chapterScreenNotes[chapterIndex], notesText].filter(Boolean).join(" ");
          described += batch.length;
        }
        setStep(2, `Described ${frames.length} on-screen frames in ${plan.length} call${plan.length === 1 ? "" : "s"}.`);
      }

      const audioMinutes = chunks.reduce((sum, c) => sum + c.duration, 0) / 60;
      const transcriptionUsd = audioMinutes * PRICES.nova3PerMinute;
      const notesUsd = claudeUsageCost(notesResponse.usage);
      const framesUsd = claudeUsageCost(framesUsage);
      const framesCaptured = frames.length;
      releaseSource("The recording, its audio parts and all captured frames were deleted from this tab. Only the transcript, notes and frame descriptions below are kept.");
      setStep(3, "Source recording and frames deleted.");
      setResult({
        fileName: file?.name || session.fileName || "recording",
        durationSeconds: info.durationSeconds,
        turns,
        speakerNames: {},
        notes,
        frameNotes,
        chapterScreenNotes,
        framesCaptured,
        warnings,
        cost: {
          audioMinutes,
          transcriptionUsd,
          notesUsage: notesResponse.usage,
          framesUsage,
          notesUsd,
          framesUsd,
          totalUsd: transcriptionUsd + notesUsd + framesUsd,
        },
      });
      setStage("review");
    } catch (err) {
      fail(err);
    }
  };

  const cancel = () => {
    releaseSource("Cancelled. The recording was released from this tab.");
    onClose();
  };

  const send = async () => {
    if (!result) return;
    setSending(true);
    try {
      onSave(result);
      onClose();
      await onSendToBacklog(buildBacklogParts(result), `Recording: ${result.fileName}`, result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const speakers: number[] = result ? Array.from(new Set<number>(result.turns.map((t) => t.speaker))).sort((a, b) => a - b) : [];

  return (
    <div className="fixed inset-0 z-[60] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4" data-testid="import-recording-dialog">
      <div className="w-full max-w-3xl max-h-[90vh] overflow-y-auto bg-[#121216] border border-white/10 rounded-2xl p-6 text-sm text-gray-200 space-y-4">
        <div className="flex justify-between items-center">
          <h2 className="text-base font-bold tracking-wide text-white">Import recording</h2>
          <button onClick={cancel} aria-label="Close" className="text-gray-400 hover:text-white">✕</button>
        </div>

        {stage === "select" && (
          <div className="space-y-4">
            <p className="text-gray-400">Upload a meeting recording (audio or video) from your device. It is processed in this tab and by the transcription and AI services below, then deleted; only the transcript and notes are kept.</p>
            <input
              ref={fileInputRef}
              type="file"
              accept="audio/*,video/*,.mp4,.mov,.mkv,.webm,.m4a,.mp3,.wav,.ogg"
              data-testid="recording-file"
              onChange={(e) => setFile(e.target.files?.[0] || null)}
              className="block w-full text-xs text-gray-300 file:mr-3 file:px-3 file:py-2 file:rounded file:border-0 file:bg-blue-500/20 file:text-blue-200"
            />
            {file && <p className="text-xs text-gray-400">{file.name} · {(file.size / 1e6).toFixed(1)} MB</p>}
            <label className="flex items-start gap-2">
              <input type="checkbox" checked={includeScreen} onChange={(e) => setIncludeScreen(e.target.checked)} data-testid="include-screen" className="mt-1" />
              <span><span className="text-white">Include what was on screen</span> <span className="text-gray-400">(video only: captures a still at the start and at every screen change, and has Claude read slides, screens and text so backlog items can cite them. Audio-only files skip this.)</span></span>
            </label>
            <label className="flex items-start gap-2 p-3 rounded-lg border border-amber-500/30 bg-amber-500/5">
              <input type="checkbox" checked={attested} onChange={(e) => setAttested(e.target.checked)} data-testid="attest" className="mt-1" />
              <span><span className="text-white font-semibold">I own this recording or have the rights to use it, and everyone recorded knew and agreed to being recorded</span> <span className="text-gray-400">and to its processing by AI services. Some US states (including California, Florida, Illinois, Maryland, Massachusetts, Montana, New Hampshire, Pennsylvania and Washington) require every party's consent to record.</span></span>
            </label>
            <div className="text-xs text-gray-400 space-y-2 p-3 rounded-lg bg-white/5">
              <p><span className="text-gray-200">Where your data goes:</span> audio is sent to Cloudflare Workers AI (Deepgram Nova-3, hosted by Cloudflare, zero data retention). The transcript and on-screen frames are sent to the Anthropic API (Claude Opus 5.5), which does not train on API data by default. Nothing is stored on our servers.</p>
              <p><span className="text-gray-200">Voices and faces:</span> speakers are told apart within this one recording only ("Speaker 1", "Speaker 2"); no voiceprint or face data is stored or matched across recordings, and no one is identified. Names come only from what you type. Laws such as Illinois BIPA treat voiceprints and face geometry as biometric data.</p>
              <details>
                <summary className="cursor-pointer text-blue-300">Recording notice to paste into meeting invites</summary>
                <p className="mt-2 p-2 rounded bg-black/30 select-all" data-testid="invite-notice">{INVITE_NOTICE}</p>
              </details>
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={cancel} className="px-4 py-2 rounded bg-white/5 border border-white/10">Cancel</button>
              <button onClick={prepare} disabled={!file || !attested} data-testid="prepare" className="px-4 py-2 rounded bg-blue-600 text-white disabled:opacity-40">Prepare</button>
            </div>
          </div>
        )}

        {(stage === "preparing" || stage === "processing") && (
          <div className="space-y-2" data-testid="recording-progress">
            <p className="text-white">{stage === "preparing" ? "Preparing in your browser (no cost yet)..." : "Processing... keep this tab open."}</p>
            {frameCount > 0 && <p className="text-xs text-blue-300">On-screen frames: {frameCount}</p>}
            <ul className="text-xs font-mono text-gray-300 space-y-1">
              {progress.filter(Boolean).map((line, index) => <li key={index}>• {line}</li>)}
            </ul>
          </div>
        )}

        {stage === "estimate" && estimate && (
          <div className="space-y-3" data-testid="cost-estimate">
            <ul className="text-xs font-mono text-gray-300 space-y-1">
              {progress.filter(Boolean).map((line, index) => <li key={index}>• {line}</li>)}
            </ul>
            <div className="p-4 rounded-lg bg-white/5 border border-white/10">
              <p className="text-white font-semibold mb-2">Estimated cost: {usd(estimate.total)}</p>
              <table className="text-xs w-full">
                <tbody>
                  <tr><td>Transcription (Workers AI Nova-3, ${PRICES.nova3PerMinute}/audio min)</td><td className="text-right">{usd(estimate.transcription)}</td></tr>
                  <tr><td>Notes: chapters, summary, action items (Claude Opus 5.5, ${PRICES.opusInputPerMTok}/${PRICES.opusOutputPerMTok} per M tokens)</td><td className="text-right">{usd(estimate.notes)}</td></tr>
                  <tr><td>On-screen frames: {estimate.frameCount} images, ~{estimate.frameInputTokens.toLocaleString()} image tokens (Opus 5.5)</td><td className="text-right">{usd(estimate.frames)}</td></tr>
                  <tr><td>Backlog analysis when you send it (current writer model, est. at Sonnet 4.6 ${PRICES.backlogInputPerMTok}/${PRICES.backlogOutputPerMTok})</td><td className="text-right">{usd(estimate.backlog)}</td></tr>
                </tbody>
              </table>
              <p className="text-[10px] text-gray-500 mt-2">Estimate; Claude's thinking tokens vary. Actual usage is shown after processing. Prices: {PRICE_SOURCES.join(" · ")}</p>
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={cancel} className="px-4 py-2 rounded bg-white/5 border border-white/10">Cancel and delete</button>
              <button onClick={process} data-testid="start-processing" className="px-4 py-2 rounded bg-blue-600 text-white">Process ({usd(estimate.total - estimate.backlog)} now)</button>
            </div>
          </div>
        )}

        {stage === "error" && (
          <div className="space-y-3" data-testid="recording-error">
            <p className="p-3 rounded-lg border border-red-500/40 bg-red-500/10 text-red-200">{error}</p>
            <ul className="text-xs font-mono text-gray-400 space-y-1">
              {progress.filter(Boolean).map((line, index) => <li key={index}>• {line}</li>)}
            </ul>
            {deletedNote && <p className="text-xs text-gray-400">{deletedNote}</p>}
            <div className="flex justify-end gap-2">
              <button onClick={() => { setStage("select"); setAttested(false); setError(null); setProgress([]); }} className="px-4 py-2 rounded bg-white/5 border border-white/10">Start over</button>
              <button onClick={onClose} className="px-4 py-2 rounded bg-white/10">Close</button>
            </div>
          </div>
        )}

        {stage === "review" && result && (
          <div className="space-y-4" data-testid="recording-review">
            {deletedNote && <p className="text-xs text-emerald-300">{deletedNote}</p>}
            {result.warnings.length > 0 && (
              <ul className="p-3 rounded-lg border border-amber-500/40 bg-amber-500/10 text-amber-100 text-xs space-y-1">
                {result.warnings.map((w, i) => <li key={i}>⚠ {w}</li>)}
              </ul>
            )}
            <div>
              <h3 className="text-xs uppercase text-blue-300 mb-1">Speakers</h3>
              <div className="flex flex-wrap gap-2">
                {speakers.map((speaker) => (
                  <input
                    key={speaker}
                    placeholder={speakerLabel(speaker)}
                    value={result.speakerNames[speaker] || ""}
                    onChange={(e) => setResult({ ...result, speakerNames: { ...result.speakerNames, [speaker]: e.target.value } })}
                    className="px-2 py-1 rounded bg-black/40 border border-white/10 text-xs w-40"
                  />
                ))}
              </div>
            </div>
            <div>
              <h3 className="text-xs uppercase text-blue-300 mb-1">Summary</h3>
              <textarea
                value={result.notes.summary}
                onChange={(e) => setResult({ ...result, notes: { ...result.notes, summary: e.target.value } })}
                className="w-full h-24 p-2 rounded bg-black/40 border border-white/10 text-xs"
              />
            </div>
            <div>
              <h3 className="text-xs uppercase text-blue-300 mb-1">Chapters</h3>
              <ol className="space-y-2 text-xs">
                {result.notes.chapters.map((chapter, index) => (
                  <li key={index} className="p-2 rounded bg-white/5">
                    <p className="text-white">{index + 1}. {chapter.title} <span className="text-gray-500">[{formatTimestamp(chapter.start_seconds)}-{formatTimestamp(chapter.end_seconds)}]</span></p>
                    <p className="text-gray-400">{chapter.summary}</p>
                    {result.frameNotes.filter((f) => f.chapterIndex === index).map((frame) => (
                      <p key={frame.id} className="text-gray-300 mt-1">🖥 [{formatTimestamp(frame.time)}] {frame.description} {frame.visibleText && <span className="text-gray-500">"{frame.visibleText}"</span>}</p>
                    ))}
                  </li>
                ))}
              </ol>
            </div>
            {result.notes.action_items.length > 0 && (
              <div>
                <h3 className="text-xs uppercase text-blue-300 mb-1">Action items</h3>
                <ul className="text-xs space-y-1">{result.notes.action_items.map((a, i) => <li key={i}>• {a.owner}: {a.task}{a.due ? ` (due ${a.due})` : ""}</li>)}</ul>
              </div>
            )}
            {result.notes.decisions.length > 0 && (
              <div>
                <h3 className="text-xs uppercase text-blue-300 mb-1">Decisions</h3>
                <ul className="text-xs space-y-1">{result.notes.decisions.map((d, i) => <li key={i}>• {d.text}</li>)}</ul>
              </div>
            )}
            {result.notes.open_questions.length > 0 && (
              <div>
                <h3 className="text-xs uppercase text-blue-300 mb-1">Open questions</h3>
                <ul className="text-xs space-y-1">{result.notes.open_questions.map((q, i) => <li key={i}>• {q.text}</li>)}</ul>
              </div>
            )}
            <p className="text-xs text-gray-400" data-testid="recording-cost">
              Frames captured: {result.framesCaptured}. Cost so far: {usd(result.cost.totalUsd)} (transcription {usd(result.cost.transcriptionUsd)} for {result.cost.audioMinutes.toFixed(1)} audio min; notes {usd(result.cost.notesUsd)}, {result.cost.notesUsage.input_tokens.toLocaleString()} in / {result.cost.notesUsage.output_tokens.toLocaleString()} out tokens; on-screen {usd(result.cost.framesUsd)}, {result.cost.framesUsage.input_tokens.toLocaleString()} in / {result.cost.framesUsage.output_tokens.toLocaleString()} out tokens).
            </p>
            <details className="text-xs">
              <summary className="cursor-pointer text-blue-300">Transcript</summary>
              <pre className="whitespace-pre-wrap mt-2 p-2 rounded bg-black/30 max-h-80 overflow-y-auto">{formatTurns(result.turns, result.speakerNames)}</pre>
            </details>
            {error && <p className="p-3 rounded-lg border border-red-500/40 bg-red-500/10 text-red-200">{error}</p>}
            <div className="flex justify-end gap-2">
              <button onClick={() => { onSave(result); onClose(); }} data-testid="save-only" className="px-4 py-2 rounded bg-white/5 border border-white/10">Save to logs only</button>
              <button onClick={send} disabled={sending} data-testid="send-to-backlog" className="px-4 py-2 rounded bg-blue-600 text-white disabled:opacity-40">{sending ? "Sending..." : "Send to backlog"}</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default ImportRecordingDialog;
