import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ffmpegAvailable,
  ffmpegPath,
  normalizeToPcm16,
  sniffContainer,
  AudioFormatError,
} from "./audioFormat";

let dir: string;
/** Generate a 1 s 440 Hz tone in the given ffmpeg output format. */
function tone(name: string, args: string[]): Buffer {
  const out = join(dir, name);
  execFileSync(ffmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    ...args, out,
  ]);
  return readFileSync(out);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "aie-audiofmt-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("sniffContainer (magic bytes, never file names)", () => {
  const b = (s: string, at = 0) => {
    const buf = Buffer.alloc(16);
    buf.write(s, at, "latin1");
    return buf;
  };
  it.each([
    [b("RIFF____WAVE"), "wav"],
    [b("RIFFbroken!!"), "wav"],
    [b("ftypM4A ", 4), "mp4"],
    [b("ftyp3gp4", 4), "mp4"],
    [b("OggS"), "ogg"],
    [Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0]), "webm"],
    [b("#!AMR\n"), "amr"],
    [b("fLaC"), "flac"],
    [b("caff"), "caf"],
    [b("ID3"), "mp3"],
    [Buffer.from([0xff, 0xf1, 0x50, 0x80]), "adts"],
    [Buffer.from([0xff, 0xfb, 0x90, 0x64]), "mp3"],
    [Buffer.from([1, 0, 2, 0]), "pcm"],
  ])("%#: identifies %s", (buf, expected) =>
    expect(sniffContainer(buf as Buffer)).toBe(expected),
  );
});

describe("normalizeToPcm16 (real ffmpeg, bundled ffmpeg-static)", () => {
  it("uses a runnable ffmpeg binary", async () => {
    expect(await ffmpegAvailable()).toBe(true);
  });

  it("decodes Android-style AAC-in-MP4 even when it was 'named' .wav", async () => {
    // Android MediaRecorder MPEG_4/AAC: moov atom at the end (no faststart).
    const m4a = tone("android.wav", ["-c:a", "aac", "-ar", "44100", "-ac", "1", "-f", "mp4"]);
    expect(sniffContainer(m4a)).toBe("mp4");
    const out = await normalizeToPcm16(m4a);
    expect(out.container).toBe("mp4");
    expect(out.transcoded).toBe(true);
    // ~1 s at 24 kHz mono PCM16 ≈ 48 000 bytes (AAC priming can add a little)
    expect(out.pcm.length).toBeGreaterThan(44_000);
    expect(out.pcm.length).toBeLessThan(54_000);
    expect(out.pcm.length % 2).toBe(0);
  });

  it("decodes raw ADTS AAC (Android AAC_ADTS)", async () => {
    const aac = tone("clip.aac", ["-c:a", "aac", "-ac", "1", "-f", "adts"]);
    expect(sniffContainer(aac)).toBe("adts");
    const out = await normalizeToPcm16(aac);
    expect(out.pcm.length).toBeGreaterThan(44_000);
  });

  it("strips a PCM16 24 kHz mono WAV in-process (no ffmpeg)", async () => {
    const wav = tone("ok.wav", ["-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le"]);
    const out = await normalizeToPcm16(wav);
    expect(out).toMatchObject({ container: "wav", transcoded: false });
    expect(out.pcm.length).toBe(48_000);
  });

  it("resamples a 44.1 kHz stereo WAV", async () => {
    const wav = tone("cd.wav", ["-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le"]);
    const out = await normalizeToPcm16(wav);
    expect(out).toMatchObject({ container: "wav", transcoded: true });
    expect(Math.abs(out.pcm.length - 48_000)).toBeLessThan(200);
  });

  it("passes headerless PCM16 through untouched", async () => {
    const pcm = Buffer.alloc(4800);
    expect((await normalizeToPcm16(pcm)).pcm).toBe(pcm);
  });

  it("rejects garbage with a coded error instead of forwarding it", async () => {
    const junk = Buffer.concat([Buffer.from("....ftypM4A "), Buffer.alloc(200, 7)]);
    await expect(normalizeToPcm16(junk)).rejects.toMatchObject({
      code: "decode_failed",
    });
    await expect(normalizeToPcm16(Buffer.from([1, 2, 3]))).rejects.toBeInstanceOf(
      AudioFormatError,
    );
  });
});
