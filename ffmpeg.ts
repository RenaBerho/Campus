import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import ffmpegStatic from "ffmpeg-static";
import ffmpeg from "fluent-ffmpeg";

const ffmpegBinary: string | null =
  (ffmpegStatic as unknown as string | null) ?? null;

// Si ffmpeg-static no resuelve el binario, fluent-ffmpeg intentará usar el ffmpeg del PATH.
if (ffmpegBinary) {
  ffmpeg.setFfmpegPath(ffmpegBinary);
}

export type ProgressCallback = (percent: number) => void;

/** Crea un directorio temporal exclusivo para un trabajo de procesamiento. */
export async function createWorkDir(prefix = "campus-media-"): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/** Elimina el directorio temporal y todo su contenido (nunca lanza). */
export async function removeWorkDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

function runCommand(
  command: ffmpeg.FfmpegCommand,
  onProgress?: ProgressCallback
): Promise<void> {
  return new Promise((resolve, reject) => {
    command
      .on("progress", (progress: { percent?: number }) => {
        if (
          onProgress &&
          typeof progress.percent === "number" &&
          Number.isFinite(progress.percent)
        ) {
          onProgress(Math.max(0, Math.min(100, Math.round(progress.percent))));
        }
      })
      .on("error", (error: Error, _stdout: unknown, stderr: unknown) => {
        const tail = typeof stderr === "string" ? stderr.slice(-500) : "";
        if (/does not contain any stream|matches no streams/i.test(tail)) {
          reject(new Error("El archivo no contiene una pista de audio."));
          return;
        }
        reject(
          new Error(`ffmpeg falló: ${error.message}${tail ? ` | ${tail}` : ""}`)
        );
      })
      .on("end", () => resolve())
      .run();
  });
}

/**
 * Video → MP4 liviano para leer pizarrón/diapositivas:
 * máx. 720p, 12 fps, libx264 CRF 28, audio AAC mono 64 kbps.
 * El keyframe cada 2 s (24 frames a 12 fps) permite cortar luego en tramos precisos.
 */
export async function compressVideo(
  inputPath: string,
  outputPath: string,
  onProgress?: ProgressCallback
): Promise<void> {
  const command = ffmpeg(inputPath)
    .outputOptions([
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-vf",
      "scale=-2:min(720\\,ih),fps=12",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "28",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "24",
      "-keyint_min",
      "24",
      "-sc_threshold",
      "0",
      "-c:a",
      "aac",
      "-ac",
      "1",
      "-b:a",
      "64k",
      "-movflags",
      "+faststart",
    ])
    .output(outputPath);
  await runCommand(command, onProgress);
}

/**
 * Audio (o audio extraído de un MP4) → MP3 mono 32 kbps a 16 kHz.
 * 90 minutos ≈ 21,6 MB.
 */
export async function compressAudioToMp3(
  inputPath: string,
  outputPath: string,
  onProgress?: ProgressCallback
): Promise<void> {
  const command = ffmpeg(inputPath)
    .outputOptions([
      "-vn",
      "-map",
      "0:a:0",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "32k",
      "-ac",
      "1",
      "-ar",
      "16000",
    ])
    .output(outputPath);
  await runCommand(command, onProgress);
}

/**
 * Decodifica cualquier audio/video a PCM float32 little-endian, mono, 16 kHz
 * (el formato que necesita Whisper). Se escribe a disco para no cargar horas de audio en RAM.
 */
export async function decodeToFloat32(
  inputPath: string,
  outputPath: string,
  onProgress?: ProgressCallback
): Promise<void> {
  const command = ffmpeg(inputPath)
    .outputOptions([
      "-vn",
      "-map",
      "0:a:0",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-f",
      "f32le",
    ])
    .output(outputPath);
  await runCommand(command, onProgress);
}

/**
 * Corta un archivo en tramos de `segmentSeconds` sin recodificar (-c copy).
 * Devuelve las rutas ordenadas. En video el corte cae en el keyframe más cercano
 * (con compressVideo hay uno cada 2 s, así que la deriva es de pocos segundos).
 */
export async function splitMedia(
  inputPath: string,
  workDir: string,
  segmentSeconds: number,
  ext: "mp4" | "mp3"
): Promise<string[]> {
  const outDir = await fs.mkdtemp(path.join(workDir, "split-"));
  const pattern = path.join(outDir, `part-%03d.${ext}`);
  const maps =
    ext === "mp4"
      ? ["-map", "0:v:0", "-map", "0:a:0?"]
      : ["-map", "0:a:0"];

  const command = ffmpeg(inputPath)
    .outputOptions([
      ...maps,
      "-c",
      "copy",
      "-f",
      "segment",
      "-segment_time",
      String(Math.max(1, Math.floor(segmentSeconds))),
      "-reset_timestamps",
      "1",
    ])
    .output(pattern);
  await runCommand(command);

  const files = (await fs.readdir(outDir))
    .filter((name) => /^part-\d+\./.test(name))
    .sort();
  if (files.length === 0) {
    throw new Error("ffmpeg no generó ningún tramo al dividir el archivo.");
  }
  return files.map((name) => path.join(outDir, name));
}

/** Duración en segundos leída de la salida de `ffmpeg -i` (ffmpeg-static no trae ffprobe). */
export function probeDurationSeconds(filePath: string): Promise<number | null> {
  return new Promise((resolve) => {
    if (!ffmpegBinary) {
      resolve(null);
      return;
    }
    const child = spawn(ffmpegBinary, ["-hide_banner", "-i", filePath]);
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", () => resolve(null));
    child.on("close", () => {
      const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
      if (!match) {
        resolve(null);
        return;
      }
      resolve(
        Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
      );
    });
  });
}