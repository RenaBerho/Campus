import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import ffmpegStatic from "ffmpeg-static";
import ffmpeg from "fluent-ffmpeg";

const ffmpegBinary: string | null =
  (ffmpegStatic as unknown as string | null) ?? null;

if (ffmpegBinary) ffmpeg.setFfmpegPath(ffmpegBinary);

export type ProgressCallback = (percent: number) => void;

export async function createWorkDir(prefix = "campus-media-"): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function removeWorkDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

function runCommand(command: ffmpeg.FfmpegCommand, onProgress?: ProgressCallback): Promise<void> {
  return new Promise((resolve, reject) => {
    command
      .on("progress", (progress: { percent?: number }) => {
        if (onProgress && typeof progress.percent === "number" && Number.isFinite(progress.percent)) {
          onProgress(Math.max(0, Math.min(100, Math.round(progress.percent))));
        }
      })
      .on("error", (error: Error, _stdout: unknown, stderr: unknown) => {
        const tail = typeof stderr === "string" ? stderr.slice(-500) : "";
        if (/does not contain any stream|matches no streams/i.test(tail)) {
          reject(new Error("El archivo no contiene una pista de audio."));
          return;
        }
        reject(new Error(`ffmpeg falló: ${error.message}${tail ? ` | ${tail}` : ""}`));
      })
      .on("end", () => resolve())
      .run();
  });
}

export async function compressVideo(inputPath: string, outputPath: string, onProgress?: ProgressCallback): Promise<void> {
  const command = ffmpeg(inputPath)
    .outputOptions(["-map", "0:v:0", "-map", "0:a:0?", "-vf", "scale=-2:min(720\\,ih),fps=12", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p", "-g", "24", "-keyint_min", "24", "-sc_threshold", "0", "-c:a", "aac", "-ac", "1", "-b:a", "64k", "-movflags", "+faststart"])
    .output(outputPath);
  await runCommand(command, onProgress);
}

export async function compressAudioToMp3(inputPath: string, outputPath: string, onProgress?: ProgressCallback): Promise<void> {
  const command = ffmpeg(inputPath)
    .outputOptions(["-vn", "-map", "0:a:0", "-c:a", "libmp3lame", "-b:a", "32k", "-ac", "1", "-ar", "16000"])
    .output(outputPath);
  await runCommand(command, onProgress);
}

export async function decodeToFloat32(inputPath: string, outputPath: string, onProgress?: ProgressCallback): Promise<void> {
  const command = ffmpeg(inputPath)
    .outputOptions(["-vn", "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "f32le"])
    .output(outputPath);
  await runCommand(command, onProgress);
}

export async function splitMedia(inputPath: string, workDir: string, segmentSeconds: number, ext: "mp4" | "mp3"): Promise<string[]> {
  const outDir = await fs.mkdtemp(path.join(workDir, "split-"));
  const pattern = path.join(outDir, `part-%03d.${ext}`);
  const maps = ext === "mp4" ? ["-map", "0:v:0", "-map", "0:a:0?"] : ["-map", "0:a:0"];
  const command = ffmpeg(inputPath)
    .outputOptions([...maps, "-c", "copy", "-f", "segment", "-segment_time", String(Math.max(1, Math.floor(segmentSeconds))), "-reset_timestamps", "1"])
    .output(pattern);
  await runCommand(command);
  const files = (await fs.readdir(outDir)).filter((name) => /^part-\d+\./.test(name)).sort();
  if (files.length === 0) throw new Error("ffmpeg no generó ningún tramo al dividir el archivo.");
  return files.map((name) => path.join(outDir, name));
}

export function probeDurationSeconds(filePath: string): Promise<number | null> {
  return new Promise((resolve) => {
    if (!ffmpegBinary) return resolve(null);
    const child = spawn(ffmpegBinary, ["-hide_banner", "-i", filePath]);
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", () => resolve(null));
    child.on("close", () => {
      const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
      if (!match) return resolve(null);
      resolve(Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]));
    });
  });
}
