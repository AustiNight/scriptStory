# Import recording (2026-12-08)

Source design: `~/ops/audit-2026-12/videovortex-repurpose/DESIGN.md` §3 #3, §4, §5, plus the
owner decisions of 2026-12-08 and the owner-approved "Include what was on screen" addition.

## Owner decisions this plan follows

- Lives inside ScriptStories (behind its Access app).
- Transcription: Cloudflare Workers AI `@cf/deepgram/nova-3` with speaker labels. Long audio is
  split into chunks; no direct Deepgram account.
- Notes model: Claude Opus 5.5 (`claude-opus-5-5`).
- **Uploaded recordings are not kept.** The source file and everything derived from it that is
  not an output (audio chunks, frames) is deleted as soon as processing finishes, and on failure.
  Only outputs stay: transcript, chapters, summary, action items, per-frame descriptions.
- "Include what was on screen": ON by default, visible toggle, skipped for audio-only files.
  Frames on scene change plus one at the start, timestamped, near-duplicates merged, **no count
  cap** (many frames are batched across calls, never dropped). Frame count shown while processing.
- Show a cost estimate before any paid step.

## Flow

1. **Choose file** (`Import recording` button). Video (mp4/mov/webm/mkv) or audio
   (m4a/mp3/wav/ogg/webm). Required attestation checkbox: "I own this recording or have the
   rights to use it, and everyone recorded knew and agreed to be recorded." A copy-paste
   recording notice for meeting invites, and a processing/biometric note (§ Legal below).
2. **Prepare (in the browser, free).**
   - Audio: ffmpeg.wasm (core loaded from jsDelivr; the 31 MB wasm is over the Workers static
     asset limit) with the file mounted via WORKERFS, so it is not copied into memory.
     Output: mono 16 kHz Opus 24 kbps. Then cut into chunks with a 15 s overlap.
   - Frames (video + toggle on): a hidden muted `<video>` plays fast (16x, halving with seek-back whenever more than 2 s of video pass between rendered frames; seeking per second where `requestVideoFrameCallback` is missing) and is sampled about once per second; each
     step is drawn small (64×36 grey) and compared with the last kept frame. A large difference
     (new slide, screen-share switch, whiteboard change) keeps a full frame: JPEG, long edge
     1920 px (readable slide text; ≈2.7k visual tokens on Opus 5.5). The first frame is always
     kept. Near-identical frames (difference hash ≤ 6/64 bits from any kept frame) are merged
     into the earlier frame as an extra "also shown at" timestamp rather than sent twice.
3. **Estimate.** Duration, chunk count and frame count are now known. The screen shows the cost
   before anything is sent: Nova-3 minutes × $0.0052; Opus 5.5 input/output at $4/$20 per MTok
   (frames at ⌈w/28⌉×⌈h/28⌉ tokens); backlog analysis on the writer model. Prices and sources are
   in `services/recordingCost.ts`.
4. **Transcribe.** Each chunk is POSTed to `POST /api/recordings/transcribe` (raw audio body).
   The Worker calls `env.AI.run("@cf/deepgram/nova-3", { audio: { body, contentType },
   diarize, utterances, punctuate, smart_format })` and returns words with times and speakers.
   Nothing is stored server-side. The browser shifts times to absolute, links speakers across
   chunks by voting on the words both chunks heard in the overlap, and cuts the overlap at its
   midpoint so no word is lost or doubled. Speakers that cannot be linked get new labels (shown).
5. **Notes.** `POST /api/recordings/notes` → Claude Opus 5.5, structured JSON output:
   chapters (title, start, end, summary), overall summary, decisions, action items (who, what,
   when, timestamp), open questions. Streaming, max_tokens 64k, `stop_reason` checked; a cut-off
   is reported, not hidden.
6. **On-screen pass.** For each chapter, its frames go to `POST /api/recordings/frames` together
   with that chapter's transcript. Opus 5.5 returns, per frame, a short description of what is
   readable on screen (screen names, buttons, error text, numbers, diagrams) and chapter-level
   "on-screen notes". Batches of at most 20 frames per call (keeps every image under the
   many-image size rule and the Worker 100 MB body limit); every frame is sent.
7. **Delete.** As soon as step 6 ends (or any step fails), the browser drops the source `File`
   reference, unmounts and deletes the ffmpeg FS, terminates the ffmpeg worker, and discards
   audio chunks and frame JPEGs. Only text outputs remain. The UI says so.
8. **Review.** Rename "Speaker 0" → a name, edit the summary, see chapters with their on-screen
   notes. **Send to backlog** saves the labelled transcript + summary into `savedTranscripts`
   and runs the existing backlog analysis one chapter at a time (part 1 of this work), with the
   chapter's on-screen descriptions appended so stories can cite what was on screen.

## Deliberate deviations from the design

- **No R2 and no Workflow.** The design stored the upload in R2 and ran a Workflow so a closed
  tab would not lose the job. The owner then decided not to keep recordings at all. Sending
  chunks straight from the browser means nothing is ever stored server-side, which satisfies
  "delete as soon as processing finishes, and on failure" by construction. Trade-off: the tab
  must stay open while processing (the UI says so). Failed chunks can be retried from the
  browser while it still holds the file.
- **No chapter audio playback** (the audio is deleted after processing by owner decision).
- **Results kept in localStorage** (`savedTranscripts`), like today's transcripts, not in R2.
  A server-side Recordings list is a follow-up.
- **Box fallback for odd codecs** is not built; ffmpeg.wasm failure shows a clear error.

## Phase-0 check

Before choosing the chunk length, send 15/30/60/120-minute test audio to Nova-3 through the
Worker and record the largest accepted size/duration and the processing time. Result recorded
below and in `server/ai/recordings.ts` (`NOVA3_CHUNK_SECONDS`).

**Result (2026-12-08, Opus 24 kbps mono 16 kHz, two-voice TTS meeting, via the deployed Worker):**

| Audio | Size | Result | Time |
| --- | --- | --- | --- |
| 10 min | 1.5 MB | OK, 1,288/1,288 words, 2 speakers | 21 s |
| 15 min | 2.2 MB | OK, 1,937 words, 2 speakers | 34 s |
| 30 min | 4.5 MB | OK, 3,869 words, 2 speakers | 60 s |
| 60 min | 8.9 MB | `3046: Request timeout` | ~121 s |
| 120 min | 17.9 MB | `3046: Request timeout` | ~122 s |

The limit is Workers AI's ~120 s processing timeout, not file size: roughly 45-55 minutes of
audio per call at best. Chunks are 15 minutes (~34 s each, a ~3.5x margin) with a 15 s overlap.

## Legal / consent (design §5)

- Own content only; upload from the device; no URL input.
- Attestation (ownership + everyone recorded consented) is required before processing.
- Copy-paste recording notice for meeting invites. All-party-consent states listed in the note.
- Biometric note: speaker labels are computed per recording by the transcription service and
  not stored as voiceprints; no matching of people across recordings; speaker names come only
  from what the user types. Frames are not used for face recognition or person matching; the
  on-screen prompt tells Claude to describe screen content and not to identify people.
- Processors named in the UI: Cloudflare Workers AI (Deepgram model hosted by Cloudflare) for
  audio, Anthropic API for transcript and frames.

## Tests

- Chunk planning, overlap stitching, speaker linking (unit).
- Frame dedupe (dHash distance) and batching (no frame dropped).
- Notes/frames request validation and Anthropic response handling (mocked fetch), including a
  cut-off (`max_tokens`) being reported.
- Cost estimate arithmetic.
- Live: TTS two-voice slide video (generated on the box with espeak-ng + ffmpeg + PIL slides),
  10–15 min. Check transcript, speakers, chapters, frames captured and that at least one
  backlog item cites on-screen content.
