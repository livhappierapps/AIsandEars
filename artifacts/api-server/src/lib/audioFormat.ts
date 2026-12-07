/**
 * audioFormat.ts — identify audio by its bytes (never by file name or hint)
 * and convert anything compressed to the one format xAI Realtime accepts:
 * raw PCM16, little-endian, 24 kHz, mono.
 *
 * Why: Middleman's Android recorder writes AAC-in-MP4 (or ADTS) into a file
 * named ".wav". Trusting the name produced garbage or hard rejections. Here
 * the container is sniffed from magic bytes and transcoded with ffmpeg.
 *
 * ffmpeg resolution order: FFMPEG_BIN env → the `ffmpeg-static` npm binary
 * (bundled at install time, so it works on Render's native Node runtime,
 * which has no system ffmpeg) → `ffmpeg` on PATH.
 */
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { extractPcm16Wav } from "@workspace/media-utils";

const execFileAsync = promisify(execFile);

export type AudioContainer =
  | "wav" // RIFF/WAVE (may still be non-PCM16 or the wrong rate)
  | "mp4" // ISO-BMFF: .m4a / .mp4 / .3gp (Android MPEG_4 + AAC)
  | "adts" // raw AAC with ADTS headers (Android AAC_ADTS)
  | "ogg"
  | "webm" // Matroska/WebM (browser MediaRecorder)
  | "amr"
  | "mp3"
  | "flac"
  | "caf" // Apple Core Audio Format
  | "pcm"; // no recognizable header: assume raw PCM16

/** ffmpeg demuxer names for each compressed container. */
const FFMPEG_DEMUXER: Record<Exclude<AudioContainer, "pcm">, string> = {
  wav: "wav",
  mp4: "mp4",
  adts: "aac",
  ogg: "ogg",
  webm: "matroska",
  amr: "amr",
  mp3: "mp3",
  flac: "flac",
  caf: "caf",
};

/** Identify the audio container from its first bytes. */
export function sniffContainer(buf: Buffer): AudioContainer {
  const ascii = (start: number, end: number) =>
    buf.length >= end ? buf.toString("latin1", start, end) : "";
  // Any RIFF header counts as WAV, even when damaged, so it is never mistaken
  // for raw PCM (the WAV path validates it strictly).
  if (ascii(0, 4) === "RIFF") return "wav";
  if (ascii(4, 8) === "ftyp") return "mp4";
  if (ascii(0, 4) === "OggS") return "ogg";
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x1a45dfa3) return "webm";
  if (ascii(0, 5) === "#!AMR") return "amr";
  if (ascii(0, 4) === "fLaC") return "flac";
  if (ascii(0, 4) === "caff") return "caf";
  if (ascii(0, 3) === "ID3") return "mp3";
  if (buf.length >= 2 && buf[0] === 0xff) {
    // 12-bit sync word. ADTS has layer bits == 00; MPEG audio (mp3) has != 00.
    if ((buf[1] & 0xf6) === 0xf0) return "adts";
    if ((buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0) return "mp3";
  }
  return "pcm";
}

export class AudioFormatError extends Error {
  constructor(
    message: string,
    readonly code:
      | "unsupported_audio"
      | "invalid_audio"
      | "decode_failed"
      | "decoder_unavailable",
  ) {
    super(message);
  }
}

let cachedFfmpeg: string | undefined;
/** Path of the ffmpeg binary to run. */
export function ffmpegPath(): string {
  if (process.env.FFMPEG_BIN) return process.env.FFMPEG_BIN;
  if (cachedFfmpeg) return cachedFfmpeg;
  try {
    const req = createRequire(import.meta.url);
    const p = req("ffmpeg-static") as string | null;
    if (p && fs.existsSync(p)) return (cachedFfmpeg = p);
  } catch {
    // fall through to PATH
  }
  return (cachedFfmpeg = "ffmpeg");
}

/** True when an ffmpeg binary can actually be executed. */
export async function ffmpegAvailable(): Promise<boolean> {
  try {
    await execFileAsync(ffmpegPath(), ["-version"], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Transcode any ffmpeg-readable container to raw PCM16 24 kHz mono.
 * Temp files (not pipes) because Android MP4 puts the moov atom at the end,
 * which needs a seekable input.
 */
export async function transcodeToPcm16(
  input: Buffer,
  container: Exclude<AudioContainer, "pcm">,
  maxSeconds = 10,
): Promise<Buffer> {
  const id = crypto.randomBytes(8).toString("hex");
  const inPath = path.join(os.tmpdir(), `aie-in-${id}`);
  const outPath = path.join(os.tmpdir(), `aie-out-${id}.pcm`);
  await fs.promises.writeFile(inPath, input, { mode: 0o600, flag: "wx" });
  try {
    await execFileAsync(
      ffmpegPath(),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-protocol_whitelist",
        "file",
        "-f",
        FFMPEG_DEMUXER[container],
        "-i",
        inPath,
        "-t",
        String(maxSeconds),
        "-vn",
        "-ar",
        "24000",
        "-ac",
        "1",
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
        outPath,
      ],
      { timeout: 15_000, maxBuffer: 1_048_576 },
    );
    const pcm = await fs.promises.readFile(outPath);
    if (!pcm.length)
      throw new AudioFormatError("Audio decoded to zero samples", "decode_failed");
    return pcm;
  } catch (err) {
    if (err instanceof AudioFormatError) throw err;
    const e = err as NodeJS.ErrnoException;
    if (e?.code === "ENOENT")
      throw new AudioFormatError(
        "Server cannot decode compressed audio (ffmpeg missing)",
        "decoder_unavailable",
      );
    throw new AudioFormatError(
      `Could not decode ${container} audio`,
      "decode_failed",
    );
  } finally {
    fs.promises.unlink(inPath).catch(() => {});
    fs.promises.unlink(outPath).catch(() => {});
  }
}

export interface NormalizedAudio {
  /** Raw PCM16 LE, 24 kHz, mono. */
  pcm: Buffer;
  /** What the bytes actually were. */
  container: AudioContainer;
  /** True when ffmpeg had to run. */
  transcoded: boolean;
}

/**
 * Turn any supported audio payload into raw PCM16 24 kHz mono.
 * - PCM16 24 kHz mono WAV: header stripped in-process (fast path).
 * - Other WAV (wrong rate, stereo, float…) and compressed containers: ffmpeg.
 * - No header: treated as raw PCM16 (must have whole 16-bit samples).
 */
export async function normalizeToPcm16(
  buf: Buffer,
  opts: { maxSeconds?: number } = {},
): Promise<NormalizedAudio> {
  if (!buf.length) throw new AudioFormatError("Audio is empty", "invalid_audio");
  const container = sniffContainer(buf);
  if (container === "pcm") {
    if (buf.length % 2)
      throw new AudioFormatError(
        "Raw PCM16 audio must contain whole 16-bit samples",
        "invalid_audio",
      );
    return { pcm: buf, container, transcoded: false };
  }
  if (container === "wav") {
    try {
      const pcm = Buffer.from(extractPcm16Wav(buf.toString("latin1")), "latin1");
      return { pcm, container, transcoded: false };
    } catch {
      // Valid RIFF but not PCM16/24k/mono (or slightly damaged): let ffmpeg try.
    }
  }
  const pcm = await transcodeToPcm16(buf, container, opts.maxSeconds);
  return { pcm, container, transcoded: true };
}
