/**
 * Browser-side work for "Import recording": read the file, cut the audio into
 * chunks with ffmpeg.wasm, and capture on-screen frames. Everything stays in
 * this tab's memory; `dispose()` releases it all (the source file reference,
 * ffmpeg's worker and file system, object URLs and frame blobs).
 */
import { FFmpeg, FFFSType } from "@ffmpeg/ffmpeg";
import { toBlobURL } from "@ffmpeg/util";
import { planAudioChunks, SceneChangeTracker } from "../server/ai/recordingLogic";

const CORE_BASE = "https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm";

/** Long edge of captured frames; readable slide text, ~2.7k Claude image tokens at 16:9. */
export const FRAME_LONG_EDGE = 1920;
const FRAME_JPEG_QUALITY = 0.85;
const FRAME_SAMPLE_SECONDS = 1;
const THUMB_W = 64;
const THUMB_H = 36;

export interface CapturedFrame {
  id: string;
  time: number;
  alsoShownAt: number[];
  blob: Blob;
  width: number;
  height: number;
  bytes: number;
}

export interface AudioChunk {
  index: number;
  start: number;
  duration: number;
  blob: Blob;
}

export interface MediaInfo {
  durationSeconds: number;
  hasVideo: boolean;
  videoDecodable: boolean;
  width: number;
  height: number;
}

const loadVideoElement = (url: string): Promise<HTMLVideoElement> =>
  new Promise((resolve, reject) => {
    const video = document.createElement("video");
    video.preload = "auto";
    video.muted = true;
    video.playsInline = true;
    video.crossOrigin = "anonymous";
    const cleanup = () => {
      video.removeEventListener("loadeddata", onLoaded);
      video.removeEventListener("error", onError);
    };
    const onLoaded = () => {
      cleanup();
      resolve(video);
    };
    const onError = () => {
      cleanup();
      reject(new Error("The browser could not decode this file's video track."));
    };
    video.addEventListener("loadeddata", onLoaded);
    video.addEventListener("error", onError);
    video.src = url;
  });

const seek = (video: HTMLVideoElement, time: number): Promise<void> =>
  new Promise((resolve, reject) => {
    const onSeeked = () => {
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
      resolve();
    };
    const onError = () => {
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
      reject(new Error(`Seeking the video to ${time.toFixed(1)}s failed.`));
    };
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("error", onError);
    video.currentTime = time;
  });

const canvasToJpeg = (canvas: HTMLCanvasElement): Promise<Blob> =>
  new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Could not encode a frame as JPEG."))),
      "image/jpeg",
      FRAME_JPEG_QUALITY,
    );
  });

export const blobToBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(reader.error || new Error("Could not read a frame."));
    reader.readAsDataURL(blob);
  });

export class RecordingSession {
  private file: File | null;
  private objectUrl: string | null = null;
  private ffmpeg: FFmpeg | null = null;
  private video: HTMLVideoElement | null = null;
  frames: CapturedFrame[] = [];
  chunks: AudioChunk[] = [];
  info: MediaInfo | null = null;

  constructor(file: File) {
    this.file = file;
  }

  get fileName(): string {
    return this.file?.name || "";
  }

  /** Reads duration and whether there is a decodable video track. */
  async probe(): Promise<MediaInfo> {
    if (!this.file) throw new Error("The recording was already released.");
    this.objectUrl = URL.createObjectURL(this.file);
    let info: MediaInfo = { durationSeconds: 0, hasVideo: false, videoDecodable: false, width: 0, height: 0 };
    try {
      const video = await loadVideoElement(this.objectUrl);
      this.video = video;
      const hasVideo = video.videoWidth > 0 && video.videoHeight > 0;
      info = {
        durationSeconds: Number.isFinite(video.duration) ? video.duration : 0,
        hasVideo,
        videoDecodable: hasVideo,
        width: video.videoWidth,
        height: video.videoHeight,
      };
    } catch {
      // Not decodable by the browser (e.g. some .mkv/.mov codecs); ffmpeg still reads the audio.
      info.hasVideo = this.file.type.startsWith("video/");
    }
    if (!(info.durationSeconds > 0)) {
      info.durationSeconds = await this.ffmpegDuration();
    }
    if (!(info.durationSeconds > 0)) {
      throw new Error("Could not read the recording's length. Is it an audio or video file?");
    }
    this.info = info;
    return info;
  }

  private async loadFfmpeg(onLog?: (line: string) => void): Promise<FFmpeg> {
    if (this.ffmpeg) return this.ffmpeg;
    if (!this.file) throw new Error("The recording was already released.");
    const ffmpeg = new FFmpeg();
    if (onLog) ffmpeg.on("log", ({ message }) => onLog(message));
    await ffmpeg.load({
      coreURL: await toBlobURL(`${CORE_BASE}/ffmpeg-core.js`, "text/javascript"),
      wasmURL: await toBlobURL(`${CORE_BASE}/ffmpeg-core.wasm`, "application/wasm"),
    });
    await ffmpeg.createDir("/in");
    // WORKERFS reads the file lazily from disk; it is never copied into wasm memory.
    await ffmpeg.mount(FFFSType.WORKERFS, { files: [this.file] }, "/in");
    this.ffmpeg = ffmpeg;
    return ffmpeg;
  }

  private async ffmpegDuration(): Promise<number> {
    let duration = 0;
    const ffmpeg = await this.loadFfmpeg((line) => {
      const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
      if (match) duration = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    });
    await ffmpeg.exec(["-hide_banner", "-i", `/in/${this.file!.name}`]).catch(() => undefined);
    return duration;
  }

  /**
   * Cuts the audio into mono 16 kHz Opus chunks of `chunkSeconds`, each
   * overlapping the next by `overlapSeconds`, covering the whole recording.
   */
  async extractAudioChunks(
    chunkSeconds: number,
    overlapSeconds: number,
    onProgress: (done: number, total: number) => void,
  ): Promise<AudioChunk[]> {
    if (!this.info) throw new Error("Probe the recording first.");
    const ffmpeg = await this.loadFfmpeg();
    const plan = planAudioChunks(this.info.durationSeconds, chunkSeconds, overlapSeconds);
    const input = `/in/${this.file!.name}`;
    this.chunks = [];
    for (const entry of plan) {
      onProgress(entry.index, plan.length);
      const out = `chunk${entry.index}.ogg`;
      const code = await ffmpeg.exec([
        "-hide_banner",
        "-ss", entry.start.toFixed(3),
        "-t", entry.duration.toFixed(3),
        "-i", input,
        "-vn", "-ac", "1", "-ar", "16000",
        "-c:a", "libopus", "-b:a", "24k",
        "-y", out,
      ]);
      if (code !== 0) {
        throw new Error(`ffmpeg could not extract audio for part ${entry.index + 1} of ${plan.length} (exit ${code}). Does the file have an audio track?`);
      }
      const data = (await ffmpeg.readFile(out)) as Uint8Array;
      await ffmpeg.deleteFile(out);
      if (data.byteLength === 0) {
        throw new Error(`Audio part ${entry.index + 1} of ${plan.length} came out empty.`);
      }
      this.chunks.push({ index: entry.index, start: entry.start, duration: entry.duration, blob: new Blob([data], { type: "audio/ogg" }) });
    }
    onProgress(plan.length, plan.length);
    return this.chunks;
  }

  /** Visible notes about screen capture (e.g. stretches of video that could not be sampled). */
  captureWarnings: string[] = [];

  /**
   * Samples the video about once per second and keeps a full-resolution JPEG
   * at the start and at every settled screen change. Screens shown again are
   * recorded on the earlier frame as "also shown at". No count cap.
   *
   * Uses fast muted playback read with requestVideoFrameCallback, which is
   * much faster than seeking on files with sparse keyframes. Starts at 16x and,
   * whenever more than 2 s of video pass between rendered frames, seeks back
   * and halves the speed (down to 1x) so no stretch is skipped. Falls back to
   * seeking where that API is missing. Gaps over 5 s between samples (e.g.
   * the tab was hidden) are reported in `captureWarnings`.
   */
  async captureFrames(onProgress: (seconds: number, total: number, kept: number) => void): Promise<CapturedFrame[]> {
    if (!this.info?.videoDecodable || !this.video) return [];
    const video = this.video;
    const scale = Math.min(1, FRAME_LONG_EDGE / Math.max(video.videoWidth, video.videoHeight));
    const width = Math.round(video.videoWidth * scale);
    const height = Math.round(video.videoHeight * scale);
    const thumb = document.createElement("canvas");
    thumb.width = THUMB_W;
    thumb.height = THUMB_H;
    const thumbContext = thumb.getContext("2d", { willReadFrequently: true });
    if (!thumbContext) throw new Error("Canvas is not available in this browser.");

    const tracker = new SceneChangeTracker();
    const total = this.info.durationSeconds;
    const pending: Array<Promise<void>> = [];
    const frames: CapturedFrame[] = [];
    this.frames = frames;
    this.captureWarnings = [];
    let lastSample = 0;
    let lastProgress = -10;
    const gaps: Array<[number, number]> = [];

    const sample = (time: number) => {
      if (time - lastSample > 5) gaps.push([lastSample, time]);
      lastSample = time;
      thumbContext.drawImage(video, 0, 0, THUMB_W, THUMB_H);
      const rgba = thumbContext.getImageData(0, 0, THUMB_W, THUMB_H).data;
      const grey = new Uint8Array(THUMB_W * THUMB_H);
      for (let index = 0; index < grey.length; index += 1) {
        grey[index] = (rgba[index * 4] * 299 + rgba[index * 4 + 1] * 587 + rgba[index * 4 + 2] * 114) / 1000;
      }
      const decision = tracker.decide({ time, thumb: grey });
      if (decision.action === "keep") {
        // Copy the current picture now; encode to JPEG in the background.
        const full = document.createElement("canvas");
        full.width = width;
        full.height = height;
        full.getContext("2d")!.drawImage(video, 0, 0, width, height);
        const frame: CapturedFrame = { id: `f${frames.length + 1}`, time, alsoShownAt: [], blob: new Blob(), width, height, bytes: 0 };
        frames.push(frame);
        pending.push(canvasToJpeg(full).then((blob) => {
          frame.blob = blob;
          frame.bytes = blob.size;
        }));
      } else if (decision.action === "duplicate") {
        frames[decision.ofIndex].alsoShownAt.push(time);
      }
      if (time - lastProgress >= 5) {
        lastProgress = time;
        onProgress(time, total, frames.length);
      }
    };

    const canPlaySample = typeof (video as HTMLVideoElement & { requestVideoFrameCallback?: unknown }).requestVideoFrameCallback === "function";
    if (canPlaySample) {
      await seek(video, 0);
      await new Promise<void>((resolve, reject) => {
        let next = 0.5;
        let lastMediaTime = 0;
        let rate = 16;
        let seekingBack = false;
        const v = video as HTMLVideoElement & {
          requestVideoFrameCallback: (cb: (now: number, meta: { mediaTime: number }) => void) => number;
        };
        const onFrame = (_now: number, meta: { mediaTime: number }) => {
          const time = meta.mediaTime;
          if (seekingBack) {
            seekingBack = false;
          } else if (time - lastMediaTime > 2 && rate > 1) {
            // Frames are being skipped at this speed (slow decoder or display):
            // go back to the last sampled point and play slower, so nothing is missed.
            rate = Math.max(1, rate / 2);
            video.playbackRate = rate;
            seekingBack = true;
            video.currentTime = lastMediaTime;
            v.requestVideoFrameCallback(onFrame);
            return;
          }
          lastMediaTime = time;
          if (time >= next) {
            sample(time);
            next = time + FRAME_SAMPLE_SECONDS;
          }
          if (!video.ended) v.requestVideoFrameCallback(onFrame);
        };
        const onEnded = () => {
          video.removeEventListener("ended", onEnded);
          video.removeEventListener("error", onError);
          resolve();
        };
        const onError = () => {
          video.removeEventListener("ended", onEnded);
          video.removeEventListener("error", onError);
          reject(new Error("The video stopped decoding during screen capture."));
        };
        video.addEventListener("ended", onEnded);
        video.addEventListener("error", onError);
        video.muted = true;
        video.playbackRate = rate;
        v.requestVideoFrameCallback(onFrame);
        video.play().catch(reject);
      });
      if (total - lastSample > 5) gaps.push([lastSample, total]);
    } else {
      for (let time = 0.5; time < total; time += FRAME_SAMPLE_SECONDS) {
        await seek(video, time);
        sample(time);
      }
    }
    await Promise.all(pending);
    if (gaps.length > 0) {
      const missed = gaps.reduce((sum, [a, b]) => sum + (b - a), 0);
      this.captureWarnings.push(
        `Screen capture missed ${gaps.length} stretch${gaps.length === 1 ? "" : "es"} of video (${Math.round(missed)} s in total: ${gaps.map(([a, b]) => `${Math.round(a)}-${Math.round(b)}s`).join(", ")}). Was the tab hidden? Screens shown only then may be missing.`,
      );
    }
    onProgress(total, total, frames.length);
    return frames;
  }

  /** Releases the source file, decoded media, audio chunks and frames. Safe to call more than once. */
  dispose(): void {
    if (this.video) {
      this.video.removeAttribute("src");
      this.video.load();
      this.video = null;
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    if (this.ffmpeg) {
      try {
        this.ffmpeg.terminate();
      } catch {
        // already terminated
      }
      this.ffmpeg = null;
    }
    this.frames = [];
    this.chunks = [];
    this.file = null;
  }
}
