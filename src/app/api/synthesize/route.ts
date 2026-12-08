import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { eq } from "drizzle-orm";
import ffmpegPath from "ffmpeg-static";
import ffmpeg from "fluent-ffmpeg";
import {
  FileState,
  FinishReason,
  GoogleGenAI,
  type Content,
  type Part,
} from "@google/genai";
import type { NextRequest } from "next/server";
import { db } from "@/db";
import { classes } from "@/db/schema";
import { getGeminiApiKey, getGroqApiKey } from "@/lib/env";
import { jsonError, parsePositiveIntId } from "@/lib/http";
import { parseRetryAfterSeconds, sleep } from "@/lib/llm/retry";
import {
  isOutputCapError,
  MAX_OUTPUT_TOKENS_REQUEST,
  nextOutputCap,
} from "@/lib/llm/token-limits";

export const maxDuration = 900;

if (ffmpegPath) {
  ffmpeg.setFfmpegPath(ffmpegPath);
}

const TEMP_DIR_PREFIX = "ivancampus-media-";
const STALE_TEMP_DIR_MS = 6 * 60 * 60 * 1000;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const KEEP_ALIVE_MS = 15_000;

// Compresión de video (Gemini): 720p máx., 12 fps, H.264 CRF 28, audio AAC mono 64 kbps.
const VIDEO_MAX_HEIGHT = 720;
const VIDEO_FPS = 12;
const VIDEO_CRF = 28;
const VIDEO_AUDIO_BITRATE = "64k";

// Compresión de audio: MP3 mono 16 kHz. 32 kbps => ~21,6 MB cada 90 min.
const AUDIO_SAMPLE_RATE = 16000;
const AUDIO_BITRATE_COMPRESSED = "32k";
const AUDIO_BITRATE_EXTRACTED_UNCOMPRESSED = "64k";

const GEMINI_MEDIA_MODEL = "gemini-3.5-flash";
const GEMINI_TEMPERATURE = 0.1;
const GEMINI_POLL_INTERVAL_MS = 5000;
const GEMINI_ACTIVE_TIMEOUT_MS = 45 * 60 * 1000;
const GEMINI_MAX_CONTINUATIONS = 6;
const GEMINI_MAX_RETRIES = 3;
// Hasta 50 min se procesa de una vez; si lo supera, en tramos cronológicos de 45 min.
const GEMINI_SINGLE_PASS_MAX_SECONDS = 50 * 60;
const GEMINI_WINDOW_SECONDS = 45 * 60;
const GEMINI_MIN_LAST_WINDOW_SECONDS = 5 * 60;

const GROQ_WHISPER_MODEL = "whisper-large-v3-turbo";
// Idioma de las clases: fijarlo evita que Whisper alucine en silencios o muletillas.
const WHISPER_LANGUAGE = "es";
const GROQ_MAX_FILE_BYTES = 24_000_000;
const GROQ_SEGMENT_SECONDS = 45 * 60;
const WHISPER_MAX_RETRIES = 3;
const WHISPER_MAX_WAIT_SECONDS = 90;

// Formato de párrafos de la transcripción de Whisper.
const PARAGRAPH_GAP_SECONDS = 2.5;
const PARAGRAPH_MAX_CHARS = 600;
const PARAGRAPH_MAX_SECONDS = 40;

const GEMINI_TRANSCRIPTION_SYSTEM_PROMPT = `Eres un transcriptor LITERAL de clases universitarias. Tu única tarea es transcribir textualmente, palabra por palabra, todo lo que se dice en la grabación, de principio a fin.

PROHIBIDO: resumir, condensar, parafrasear, reordenar, corregir el contenido, agrupar ideas u omitir cualquier explicación, ejemplo, comentario del docente, pregunta de alumno, respuesta o paso intermedio. No agregues introducciones, títulos de resumen, conclusiones ni comentarios propios: la salida es SOLO la transcripción en Markdown.

Reglas de formato:
- Cada párrafo empieza con una marca de tiempo [mm:ss] (aprox. cada 30-60 segundos o cuando cambia la idea o el hablante). Los minutos son acumulados desde el inicio de la grabación completa (por ejemplo [75:10]).
- Cuando cambie el hablante, indícalo ("Docente:", "Alumno:").
- Puedes omitir únicamente muletillas puramente fonéticas ("eh", "mmm"); todo lo demás se transcribe tal cual fue dicho, incluidas repeticiones y autocorrecciones.
- Transcribe de forma literal todas las fórmulas, ecuaciones, desarrollos matemáticos y enunciados, ya sean dictados o escritos, usando LaTeX ($...$ o $$...$$), paso a paso y exactamente como aparecen.
- Si la entrada es un video, cada vez que aparezca o cambie algo en el pizarrón o en una diapositiva inserta un bloque con el formato "> **[mm:ss] PIZARRÓN/DIAPOSITIVA:**" seguido de la transcripción literal de todo lo escrito (texto, fórmulas, enunciados, tablas, códigos) y la descripción exacta de gráficos y diagramas (ejes, valores, flechas, etiquetas). No sintetices nada.
- Si una parte es inaudible o ilegible escribe [inaudible] sin inventar contenido.
- No cierres antes de llegar al final del tramo pedido, aunque la salida sea muy extensa.`;

const GEMINI_CONTINUE_PROMPT =
  "Tu respuesta anterior se cortó por el límite de salida. Continúa EXACTAMENTE desde la última palabra que escribiste, sin repetir nada, sin introducción y sin reiniciar nada, con el mismo formato literal y las mismas marcas de tiempo, hasta el final del tramo pedido.";

class MediaError extends Error {
  readonly status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = "MediaError";
    this.status = status;
  }
}

type MediaPhase = "compressing" | "uploading" | "processing" | "saving";

type MediaEvent =
  | { type: "phase"; phase: MediaPhase; message: string; percent?: number }
  | { type: "ping" }
  | { type: "done"; characters: number; parts: number }
  | { type: "error"; message: string; status: number };

type SendEvent = (event: MediaEvent) => void;

interface WhisperSegment {
  start: number;
  end: number;
  text: string;
}

interface MediaJobParams {
  inputPath: string;
  workDir: string;
  extension: ".mp3" | ".mp4";
  fileName: string;
  compress: boolean;
  send: SendEvent;
}

interface MediaJobResult {
  markdown: string;
  parts: number;
}

/** [mm:ss] con minutos acumulados (pueden superar 59). */
function formatStamp(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

const STAMP_PATTERN = /\[(\d{1,3}):([0-5]\d)\]/g;

function firstStampSeconds(text: string): number | null {
  const match = /\[(\d{1,3}):([0-5]\d)\]/.exec(text);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function shiftStamps(text: string, offsetSeconds: number): string {
  return text.replace(STAMP_PATTERN, (_whole, minutes: string, seconds: string) => {
    const total = Number(minutes) * 60 + Number(seconds) + offsetSeconds;
    return `[${formatStamp(total)}]`;
  });
}

function runProcessCapture(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    // `ffmpeg -i archivo` sin salida termina con código 1 pero imprime los metadatos que necesitamos.
    child.on("close", () => resolve(stderr));
  });
}

/** ffmpeg-static no trae ffprobe: la duración se lee de los metadatos que imprime ffmpeg. */
async function probeDurationSeconds(filePath: string): Promise<number | null> {
  if (!ffmpegPath) return null;
  try {
    const output = await runProcessCapture(ffmpegPath, ["-hide_banner", "-i", filePath]);
    const match = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (!match) return null;
    const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch {
    return null;
  }
}

function executeFfmpeg(
  command: ffmpeg.FfmpegCommand,
  outputPath: string,
  onPercent?: (percent: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    let lastPercent = -1;
    command
      .on("progress", (progress: { percent?: number }) => {
        if (!onPercent || typeof progress.percent !== "number") return;
        const rounded = Math.max(0, Math.min(100, Math.round(progress.percent)));
        if (rounded !== lastPercent) {
          lastPercent = rounded;
          onPercent(rounded);
        }
      })
      .on("error", (error: Error, _stdout: unknown, stderr: unknown) => {
        const detail = typeof stderr === "string" ? stderr.slice(-1500) : "";
        reject(new Error(`FFmpeg falló: ${error.message}${detail ? `\n${detail}` : ""}`));
      })
      .on("end", () => resolve())
      .save(outputPath);
  });
}

function compressVideo(
  inputPath: string,
  outputPath: string,
  onPercent?: (percent: number) => void
): Promise<void> {
  const command = ffmpeg(inputPath)
    .videoCodec("libx264")
    .videoFilters(
      `scale=-2:'min(${VIDEO_MAX_HEIGHT},trunc(ih/2)*2)'`
    )
    .fps(VIDEO_FPS)
    .outputOptions([
      `-crf ${VIDEO_CRF}`,
      "-preset veryfast",
      "-pix_fmt yuv420p",
      "-movflags +faststart",
    ])
    .audioCodec("aac")
    .audioChannels(1)
    .audioBitrate(VIDEO_AUDIO_BITRATE)
    .format("mp4");
  return executeFfmpeg(command, outputPath, onPercent);
}

function compressAudio(
  inputPath: string,
  outputPath: string,
  bitrate: string,
  onPercent?: (percent: number) => void
): Promise<void> {
  const command = ffmpeg(inputPath)
    .noVideo()
    .audioCodec("libmp3lame")
    .audioChannels(1)
    .audioFrequency(AUDIO_SAMPLE_RATE)
    .audioBitrate(bitrate)
    .format("mp3");
  return executeFfmpeg(command, outputPath, onPercent);
}

async function splitAudio(
  inputPath: string,
  workDir: string,
  segmentSeconds: number
): Promise<string[]> {
  const pattern = path.join(workDir, "part-%03d.mp3");
  const command = ffmpeg(inputPath)
    .noVideo()
    .outputOptions([
      "-f segment",
      `-segment_time ${segmentSeconds}`,
      "-c copy",
      "-reset_timestamps 1",
    ]);
  await executeFfmpeg(command, pattern);
  const names = (await readdir(workDir))
    .filter((name) => /^part-\d{3}\.mp3$/.test(name))
    .sort();
  return names.map((name) => path.join(workDir, name));
}

/** Borra carpetas temporales de ejecuciones anteriores que quedaron huérfanas (p. ej. si el servidor se cortó). */
async function cleanupStaleTempDirs(): Promise<void> {
  try {
    const root = tmpdir();
    const names = await readdir(root);
    const now = Date.now();
    await Promise.all(
      names
        .filter((name) => name.startsWith(TEMP_DIR_PREFIX))
        .map(async (name) => {
          const fullPath = path.join(root, name);
          try {
            const info = await stat(fullPath);
            if (now - info.mtimeMs > STALE_TEMP_DIR_MS) {
              await rm(fullPath, { recursive: true, force: true });
            }
          } catch {
            // Si otra ejecución la borra al mismo tiempo, no hay nada que hacer.
          }
        })
    );
  } catch {
    // La limpieza de huérfanos es best-effort y nunca debe frenar el procesamiento.
  }
}

function createSizeGuard(limitBytes: number): Transform {
  let received = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > limitBytes) {
        callback(new MediaError("El archivo supera el límite de 2 GB.", 413));
        return;
      }
      callback(null, chunk);
    },
  });
}

/** Escribe el cuerpo de la request directo a disco, sin cargar el archivo completo en memoria. */
async function saveRequestBodyToDisk(
  request: NextRequest,
  destinationPath: string
): Promise<void> {
  if (!request.body) {
    throw new MediaError("La solicitud no contiene el archivo multimedia.", 400);
  }

  await pipeline(
    Readable.fromWeb(request.body as unknown as NodeReadableStream<Uint8Array>),
    createSizeGuard(MAX_UPLOAD_BYTES),
    createWriteStream(destinationPath)
  );

  const info = await stat(destinationPath);
  if (info.size === 0) {
    throw new MediaError("El archivo recibido está vacío.", 400);
  }
}

function buildDocumentHeader(fileName: string, engine: string): string {
  const title = path.basename(fileName, path.extname(fileName));
  return [
    `# Transcripción textual — ${title}`,
    "",
    `> Transcripción literal y completa generada con ${engine}. No contiene resumen ni síntesis.`,
  ].join("\n");
}

/* ------------------------------ Groq (Whisper) ------------------------------ */

async function groqTranscribeFile(
  apiKey: string,
  filePath: string
): Promise<{ segments: WhisperSegment[]; duration: number | null; text: string }> {
  const bytes = await readFile(filePath);

  for (let attempt = 0; attempt <= WHISPER_MAX_RETRIES; attempt++) {
    const form = new FormData();
    form.append(
      "file",
      new Blob([bytes], { type: "audio/mpeg" }),
      path.basename(filePath)
    );
    form.append("model", GROQ_WHISPER_MODEL);
    form.append("response_format", "verbose_json");
    form.append("temperature", "0");
    form.append("language", WHISPER_LANGUAGE);

    const response = await fetch(
      "https://api.groq.com/openai/v1/audio/transcriptions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
      }
    );
    const raw = await response.text();

    if (response.status === 429) {
      const retryAfter = parseRetryAfterSeconds(response.headers);
      const waitSeconds = retryAfter ?? 5 * (attempt + 1);
      if (attempt < WHISPER_MAX_RETRIES && waitSeconds <= WHISPER_MAX_WAIT_SECONDS) {
        await sleep(waitSeconds * 1000);
        continue;
      }
      throw new MediaError(
        retryAfter
          ? `Límite de tasa (429) en Groq Whisper. Reintenta en ~${retryAfter}s o procesa este archivo con Gemini.`
          : "Límite de tasa (429) en Groq Whisper. Espera unos segundos o procesa este archivo con Gemini.",
        429
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new MediaError(
        "GROQ_API_KEY inválida o sin permisos. Verifica tu clave en .env.",
        response.status
      );
    }

    if (response.status >= 500 && attempt < WHISPER_MAX_RETRIES) {
      await sleep(1500 * (attempt + 1));
      continue;
    }

    if (!response.ok) {
      throw new Error(`Groq Whisper (${response.status}): ${raw.slice(0, 2000)}`);
    }

    const payload = JSON.parse(raw) as {
      text?: string;
      duration?: number;
      segments?: Array<{ start?: number; end?: number; text?: string }>;
    };

    return {
      text: payload.text?.trim() ?? "",
      duration: typeof payload.duration === "number" ? payload.duration : null,
      segments: (payload.segments ?? []).map((segment) => ({
        start: segment.start ?? 0,
        end: segment.end ?? segment.start ?? 0,
        text: segment.text?.trim() ?? "",
      })),
    };
  }

  throw new MediaError("No se pudo completar la transcripción en Groq Whisper.", 502);
}

/** Agrupa los segmentos de Whisper en párrafos legibles con marca [mm:ss] absoluta. */
function buildParagraphs(segments: WhisperSegment[], offsetSeconds: number): string[] {
  const paragraphs: string[] = [];
  let current = "";
  let paragraphStart = 0;
  let lastEnd = 0;

  const flush = () => {
    if (current.trim()) {
      paragraphs.push(`[${formatStamp(paragraphStart)}] ${current.trim()}`);
    }
    current = "";
  };

  for (const segment of segments) {
    if (!segment.text) continue;
    const start = offsetSeconds + segment.start;
    const end = offsetSeconds + segment.end;

    if (current) {
      const gap = start - lastEnd;
      const elapsed = start - paragraphStart;
      const endsSentence = /[.!?…]["»”)]*$/.test(current.trim());
      if (
        gap > PARAGRAPH_GAP_SECONDS ||
        (endsSentence &&
          (current.length >= PARAGRAPH_MAX_CHARS || elapsed >= PARAGRAPH_MAX_SECONDS))
      ) {
        flush();
      }
    }

    if (!current) paragraphStart = start;
    current += (current ? " " : "") + segment.text;
    lastEnd = end;
  }

  flush();
  return paragraphs;
}

async function planGroqSegmentSeconds(
  filePath: string,
  durationSeconds: number | null
): Promise<number | null> {
  const { size } = await stat(filePath);
  if (size <= GROQ_MAX_FILE_BYTES) return null;

  let segmentSeconds = GROQ_SEGMENT_SECONDS;
  if (durationSeconds) {
    const bytesPerSecond = size / durationSeconds;
    const fitSeconds = Math.floor((GROQ_MAX_FILE_BYTES * 0.9) / bytesPerSecond);
    segmentSeconds = Math.max(60, Math.min(segmentSeconds, fitSeconds));
  }
  return segmentSeconds;
}

async function processWithGroq(params: MediaJobParams): Promise<MediaJobResult> {
  const { inputPath, workDir, extension, fileName, compress, send } = params;

  const groqKey = getGroqApiKey();
  if (!groqKey) {
    throw new MediaError("Falta configurar GROQ_API_KEY en el archivo .env.", 400);
  }

  // Whisper solo necesita audio: un .mp4 siempre se convierte a MP3; un .mp3 solo si se pidió comprimir.
  let audioPath = inputPath;
  if (extension === ".mp4" || compress) {
    send({
      type: "phase",
      phase: "compressing",
      message: compress ? "Comprimiendo archivo..." : "Extrayendo audio...",
      percent: 0,
    });
    const compressedPath = path.join(workDir, "audio.mp3");
    const bitrate = compress
      ? AUDIO_BITRATE_COMPRESSED
      : AUDIO_BITRATE_EXTRACTED_UNCOMPRESSED;
    await compressAudio(inputPath, compressedPath, bitrate, (percent) =>
      send({
        type: "phase",
        phase: "compressing",
        message: compress ? "Comprimiendo archivo..." : "Extrayendo audio...",
        percent,
      })
    );
    await rm(inputPath, { force: true });
    audioPath = compressedPath;
  }

  const durationSeconds = await probeDurationSeconds(audioPath);
  const segmentSeconds = await planGroqSegmentSeconds(audioPath, durationSeconds);

  let parts: string[];
  if (segmentSeconds) {
    send({
      type: "phase",
      phase: "compressing",
      message: "Dividiendo el audio en bloques...",
    });
    parts = await splitAudio(audioPath, workDir, segmentSeconds);
    await rm(audioPath, { force: true });
  } else {
    parts = [audioPath];
  }

  if (parts.length === 0) {
    throw new Error("FFmpeg no pudo generar fragmentos transcribibles.");
  }

  const paragraphs: string[] = [];
  let offsetSeconds = 0;

  for (let index = 0; index < parts.length; index++) {
    send({
      type: "phase",
      phase: "processing",
      message: `Transcribiendo con Whisper: parte ${index + 1} de ${parts.length}...`,
      percent: Math.round((index / parts.length) * 100),
    });

    const result = await groqTranscribeFile(groqKey, parts[index]);

    if (result.segments.length > 0) {
      paragraphs.push(...buildParagraphs(result.segments, offsetSeconds));
    } else if (result.text) {
      paragraphs.push(`[${formatStamp(offsetSeconds)}] ${result.text}`);
    }

    const partSeconds =
      result.duration ??
      (await probeDurationSeconds(parts[index])) ??
      segmentSeconds ??
      durationSeconds ??
      0;
    offsetSeconds += partSeconds;

    // Se libera disco a medida que cada parte ya fue transcripta.
    await rm(parts[index], { force: true });
  }

  const markdown = [
    buildDocumentHeader(fileName, `Groq (${GROQ_WHISPER_MODEL})`),
    "",
    paragraphs.join("\n\n"),
  ].join("\n");

  return { markdown, parts: parts.length };
}

/* ------------------------------ Gemini (File API) ------------------------------ */

interface GeminiWindow {
  start: number;
  end: number | null;
}

function buildGeminiWindows(durationSeconds: number | null): GeminiWindow[] {
  if (!durationSeconds || durationSeconds <= GEMINI_SINGLE_PASS_MAX_SECONDS) {
    return [{ start: 0, end: null }];
  }

  const windows: GeminiWindow[] = [];
  let start = 0;
  while (start + GEMINI_WINDOW_SECONDS + GEMINI_MIN_LAST_WINDOW_SECONDS < durationSeconds) {
    windows.push({ start, end: start + GEMINI_WINDOW_SECONDS });
    start += GEMINI_WINDOW_SECONDS;
  }
  windows.push({ start, end: null });
  return windows;
}

function buildGeminiUserPrompt(
  window: GeminiWindow,
  windowed: boolean,
  isVideo: boolean
): string {
  const lines: string[] = [
    "Transcribe de forma LITERAL y COMPLETA todo lo dicho en esta grabación, de principio a fin, con marcas de tiempo [mm:ss] y sin resumir, condensar ni omitir nada.",
  ];

  if (windowed) {
    const startStamp = formatStamp(window.start);
    const endText = window.end === null ? "el final de la grabación" : formatStamp(window.end);
    lines.push(
      `Este pedido cubre ÚNICAMENTE el tramo desde ${startStamp} hasta ${endText}. ${
        isVideo
          ? "El video ya viene recortado a ese tramo."
          : "Ignora todo lo anterior a ese minuto y detente al final del tramo."
      } Las marcas de tiempo deben ser ABSOLUTAS respecto al inicio de la grabación completa: el primer instante de este tramo es ${startStamp}.`
    );
  }

  if (isVideo) {
    lines.push(
      "Además, transcribe de forma literal todas las fórmulas, desarrollos matemáticos, enunciados y textos que aparezcan escritos en el pizarrón o en las diapositivas, y describe con exactitud los gráficos y diagramas. No sintetices nada."
    );
  }

  lines.push(
    "No agregues resumen, conclusiones ni comentarios propios. Continúa hasta el final del tramo."
  );
  return lines.join("\n\n");
}

function getErrorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

async function generateGeminiChunk(
  ai: GoogleGenAI,
  contents: Content[],
  outputCap: { value: number }
) {
  let capDowngrades = 0;

  for (let attempt = 0; attempt <= GEMINI_MAX_RETRIES; attempt++) {
    try {
      return await ai.models.generateContent({
        model: GEMINI_MEDIA_MODEL,
        contents,
        config: {
          systemInstruction: GEMINI_TRANSCRIPTION_SYSTEM_PROMPT,
          temperature: GEMINI_TEMPERATURE,
          maxOutputTokens: outputCap.value,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = getErrorStatus(error);

      if (
        (status === 400 || status === undefined) &&
        outputCap.value <= MAX_OUTPUT_TOKENS_REQUEST &&
        isOutputCapError(message) &&
        capDowngrades < 4
      ) {
        const lowered = nextOutputCap(outputCap.value, message);
        if (lowered) {
          outputCap.value = lowered;
          capDowngrades++;
          attempt--;
          continue;
        }
      }

      const retryable = status === 429 || status === 500 || status === 503;
      if (retryable && attempt < GEMINI_MAX_RETRIES) {
        await sleep(Math.min(30, 5 * (attempt + 1)) * 1000);
        continue;
      }

      if (status === 401 || status === 403) {
        throw new MediaError(
          "GEMINI_API_KEY inválida o sin permisos en Google AI Studio. Verifica tu clave en .env.",
          status
        );
      }
      if (status === 429) {
        throw new MediaError(
          "Límite de cuota (429) en Google AI Studio. Espera unos minutos o procesa un archivo más corto.",
          429
        );
      }
      throw error;
    }
  }

  throw new MediaError("No se pudo completar la solicitud en Gemini.", 502);
}

/** Transcribe un tramo; si la salida llega al tope de tokens, pide continuar donde quedó. */
async function transcribeGeminiWindow(
  ai: GoogleGenAI,
  params: {
    fileUri: string;
    mimeType: string;
    isVideo: boolean;
    window: GeminiWindow;
    windowed: boolean;
  },
  outputCap: { value: number }
): Promise<string> {
  const mediaPart: Part = {
    fileData: { fileUri: params.fileUri, mimeType: params.mimeType },
  };
  if (params.isVideo && params.windowed) {
    mediaPart.videoMetadata = {
      startOffset: `${params.window.start}s`,
      ...(params.window.end !== null ? { endOffset: `${params.window.end}s` } : {}),
    };
  }

  const contents: Content[] = [
    {
      role: "user",
      parts: [
        mediaPart,
        { text: buildGeminiUserPrompt(params.window, params.windowed, params.isVideo) },
      ],
    },
  ];

  let text = "";
  for (let round = 0; round <= GEMINI_MAX_CONTINUATIONS; round++) {
    const response = await generateGeminiChunk(ai, contents, outputCap);
    const chunk = response.text ?? "";
    if (!chunk.trim()) {
      if (round === 0) throw new Error("Gemini devolvió una respuesta vacía.");
      break;
    }

    text += chunk;

    const finishReason = response.candidates?.[0]?.finishReason;
    if (finishReason !== FinishReason.MAX_TOKENS) break;

    contents.push(
      { role: "model", parts: [{ text: chunk }] },
      { role: "user", parts: [{ text: GEMINI_CONTINUE_PROMPT }] }
    );
  }

  return text.trim();
}

async function processWithGemini(params: MediaJobParams): Promise<MediaJobResult> {
  const { inputPath, workDir, extension, fileName, compress, send } = params;

  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new MediaError("Falta configurar GEMINI_API_KEY en el archivo .env.", 400);
  }

  const isVideo = extension === ".mp4";
  const mimeType = isVideo ? "video/mp4" : "audio/mpeg";

  let uploadPath = inputPath;
  if (compress) {
    send({
      type: "phase",
      phase: "compressing",
      message: "Comprimiendo archivo...",
      percent: 0,
    });
    const compressedPath = path.join(workDir, isVideo ? "compressed.mp4" : "compressed.mp3");
    const onPercent = (percent: number) =>
      send({
        type: "phase",
        phase: "compressing",
        message: "Comprimiendo archivo...",
        percent,
      });

    if (isVideo) {
      await compressVideo(inputPath, compressedPath, onPercent);
    } else {
      await compressAudio(inputPath, compressedPath, AUDIO_BITRATE_COMPRESSED, onPercent);
    }

    const [original, compressed] = await Promise.all([stat(inputPath), stat(compressedPath)]);
    if (compressed.size < original.size) {
      await rm(inputPath, { force: true });
      uploadPath = compressedPath;
    } else {
      // El original ya era más liviano: se descarta la versión comprimida.
      await rm(compressedPath, { force: true });
    }
  }

  const durationSeconds = await probeDurationSeconds(uploadPath);
  const windows = buildGeminiWindows(durationSeconds);
  const windowed = windows.length > 1;

  const ai = new GoogleGenAI({ apiKey });
  send({ type: "phase", phase: "uploading", message: "Subiendo a la Gemini File API..." });

  const uploaded = await ai.files.upload({
    file: uploadPath,
    config: { mimeType, displayName: fileName },
  });

  // Ya está en Gemini: el archivo local (original o comprimido) deja de hacer falta.
  await rm(uploadPath, { force: true });

  if (!uploaded.name) {
    throw new Error("Gemini no devolvió el identificador del archivo subido.");
  }

  try {
    let current = uploaded;
    const deadline = Date.now() + GEMINI_ACTIVE_TIMEOUT_MS;
    while (current.state === FileState.PROCESSING && Date.now() < deadline) {
      send({
        type: "phase",
        phase: "uploading",
        message: "Esperando que Gemini procese el archivo...",
      });
      await sleep(GEMINI_POLL_INTERVAL_MS);
      current = await ai.files.get({ name: uploaded.name });
    }
    if (current.state !== FileState.ACTIVE) {
      if (current.state === FileState.FAILED) {
        throw new Error("Gemini reportó FAILED al procesar el archivo multimedia.");
      }
      throw new Error(
        "El archivo no alcanzó el estado ACTIVE de Gemini dentro del tiempo límite."
      );
    }

    const fileUri = current.uri ?? uploaded.uri;
    if (!fileUri) throw new Error("Gemini no devolvió la URI del archivo procesado.");

    const outputCap = { value: MAX_OUTPUT_TOKENS_REQUEST };
    const sections: string[] = [];

    for (let index = 0; index < windows.length; index++) {
      const window = windows[index];
      send({
        type: "phase",
        phase: "processing",
        message: windowed
          ? `Transcribiendo con Gemini: tramo ${index + 1} de ${windows.length} (desde ${formatStamp(window.start)})...`
          : "Transcribiendo con Gemini...",
        percent: Math.round((index / windows.length) * 100),
      });

      let text = await transcribeGeminiWindow(
        ai,
        { fileUri, mimeType, isVideo, window, windowed },
        outputCap
      );

      // Si el modelo numeró el tramo desde 00:00 en lugar de usar tiempos absolutos, se corrige el desfase.
      if (window.start > 0) {
        const first = firstStampSeconds(text);
        if (first !== null && first < window.start - 120) {
          text = shiftStamps(text, window.start);
        }
      }

      sections.push(text);
    }

    const markdown = [
      buildDocumentHeader(fileName, `Gemini (${GEMINI_MEDIA_MODEL})`),
      "",
      sections.join("\n\n"),
    ].join("\n");

    return { markdown, parts: windows.length };
  } finally {
    await ai.files.delete({ name: uploaded.name }).catch(() => undefined);
  }
}

/* ------------------------------ Handler ------------------------------ */

export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id: rawId } = await ctx.params;
  const classId = parsePositiveIntId(rawId);
  if (!classId) return jsonError("ID de clase inválido.", 400);

  const [classRow] = await db
    .select({
      id: classes.id,
      status: classes.status,
      synthesizedMd: classes.synthesizedMd,
    })
    .from(classes)
    .where(eq(classes.id, classId));
  if (!classRow) return jsonError("Clase no encontrada.", 404);

  // El archivo viaja como cuerpo crudo (no multipart) para poder escribirlo a disco en streaming.
  const provider = request.nextUrl.searchParams.get("provider");
  const fileName = request.nextUrl.searchParams.get("fileName")?.trim() ?? "";
  const compress = request.nextUrl.searchParams.get("compress") !== "0";

  if (provider !== "gemini" && provider !== "groq") {
    return jsonError("Proveedor multimedia inválido.", 400);
  }
  if (!fileName) {
    return jsonError("Debes indicar el nombre del archivo .mp4 o .mp3.", 400);
  }

  const extension = path.extname(fileName).toLowerCase();
  if (extension !== ".mp3" && extension !== ".mp4") {
    return jsonError("Solo se permiten archivos .mp3 y .mp4.", 400);
  }

  await cleanupStaleTempDirs();

  const workDir = await mkdtemp(path.join(tmpdir(), TEMP_DIR_PREFIX));
  const inputPath = path.join(workDir, `${randomUUID()}${extension}`);

  async function recordFailure(message: string) {
    await db
      .update(classes)
      .set({
        lastError: message,
        status: classRow.synthesizedMd ? classRow.status : "error",
        updatedAt: new Date(),
      })
      .where(eq(classes.id, classId as number));
  }

  try {
    await saveRequestBodyToDisk(request, inputPath);
  } catch (error) {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    const message =
      error instanceof Error ? error.message : "No se pudo recibir el archivo multimedia.";
    await recordFailure(message);
    return jsonError(message, error instanceof MediaError ? error.status : 500);
  }

  // Desde acá la respuesta es un stream NDJSON: una línea JSON por evento de progreso y un evento final.
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send: SendEvent = (event) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // El navegador cerró la conexión: el procesamiento sigue y el resultado igual se guarda.
          open = false;
        }
      };

      // Relleno inicial para que ningún navegador retenga el stream hasta juntar el primer KB.
      send({ type: "ping" });
      try {
        controller.enqueue(encoder.encode(`${" ".repeat(2048)}\n`));
      } catch {
        open = false;
      }

      const keepAlive = setInterval(() => send({ type: "ping" }), KEEP_ALIVE_MS);

      try {
        const jobParams: MediaJobParams = {
          inputPath,
          workDir,
          extension: extension as ".mp3" | ".mp4",
          fileName,
          compress,
          send,
        };
        const result =
          provider === "gemini"
            ? await processWithGemini(jobParams)
            : await processWithGroq(jobParams);

        if (!result.markdown.trim()) {
          throw new Error("El procesamiento no produjo contenido Markdown.");
        }

        send({ type: "phase", phase: "saving", message: "Guardando transcripción en SQLite..." });

        // Se guarda como .md base de la clase. La síntesis NO se dispara: la decide el usuario.
        await db
          .update(classes)
          .set({
            rawGeminiMd: result.markdown,
            status: classRow.synthesizedMd ? classRow.status : "ingested",
            lastError: null,
            updatedAt: new Date(),
          })
          .where(eq(classes.id, classId));

        send({ type: "done", characters: result.markdown.length, parts: result.parts });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Error procesando el archivo multimedia.";
        const status = error instanceof MediaError ? error.status : 500;
        await recordFailure(message).catch(() => undefined);
        send({ type: "error", message, status });
      } finally {
        clearInterval(keepAlive);
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
        try {
          controller.close();
        } catch {
          // Ya estaba cerrado.
        }
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Content-Type-Options": "nosniff",
      "X-Accel-Buffering": "no",
    },
  });
}