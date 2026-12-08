import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { eq } from "drizzle-orm";
import ffmpegPath from "ffmpeg-static";
import {
  FileState,
  FinishReason,
  GoogleGenAI,
  type Content,
} from "@google/genai";
import type { NextRequest } from "next/server";
import { db } from "@/db";
import { classes } from "@/db/schema";
import { getGeminiApiKey, getGroqApiKey } from "@/lib/env";
import { jsonError, jsonOk, parsePositiveIntId } from "@/lib/http";
import { generateWithRouter } from "@/lib/llm/router";
import { parseRetryAfterSeconds, sleep } from "@/lib/llm/retry";
import {
  isOutputCapError,
  MAX_OUTPUT_TOKENS_REQUEST,
  nextOutputCap,
} from "@/lib/llm/token-limits";
import { LlmRouterError } from "@/lib/llm/types";

export const maxDuration = 900;

const TEMP_DIR_PREFIX = "ivancampus-media-";
const STALE_TEMP_DIR_MS = 6 * 60 * 60 * 1000;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

const GEMINI_MEDIA_MODEL = "gemini-3.5-flash";
const GEMINI_POLL_INTERVAL_MS = 5000;
const GEMINI_ACTIVE_TIMEOUT_MS = 45 * 60 * 1000;
const GEMINI_MAX_CONTINUATIONS = 6;
const GEMINI_MAX_RETRIES = 3;

const GROQ_WHISPER_MODEL = "whisper-large-v3-turbo";
const GROQ_STRUCTURE_MODEL = "openai/gpt-oss-120b";
// Idioma de las clases: fijarlo evita que Whisper alucine en silencios o muletillas.
const WHISPER_LANGUAGE = "es";
const SEGMENT_SECONDS = 600;
const GROQ_FRAGMENT_MAX_OUTPUT_TOKENS = 16384;
const GROQ_CONTEXT_TAIL_CHARS = 1500;
const WHISPER_MAX_RETRIES = 3;
const WHISPER_MAX_WAIT_SECONDS = 90;

const EXTRACTION_SYSTEM_PROMPT = `Eres un transcriptor y redactor académico exhaustivo. Debes convertir la grabación completa en un apunte de cátedra en español, fiel al contenido original.

PROHIBICIÓN ABSOLUTA: no resumas, no omitas ni condenses temas, explicaciones, definiciones, hipótesis, convenciones, ecuaciones, advertencias, ejemplos o ejercicios.

Si una parte es confusa o inaudible, indícalo explícitamente entre [inaudible] sin inventar contenido.

Formato obligatorio:
- Markdown limpio y completo.
- Índice cronológico.
- Desarrollo cronológico en bloques de 10-15 minutos (indica minutos relativos).
- Todas las definiciones literalmente y con contexto.
- Todas las hipótesis y convenciones de signos.
- Todas las ecuaciones paso a paso, con variables, sustituciones y unidades.
- Todos los ejercicios completos: enunciado, datos, planteo, desarrollo, cálculos, resultado y comprobación.
- Para MP4: describe pizarra, diapositivas, gráficos, diagramas y anotaciones visibles, relacionándolos con el audio.
- Conserva ejemplos, excepciones, notas del docente, preguntas de alumnos y respuestas.
- Usa títulos, tablas, listas y bloques LaTeX cuando corresponda.
- Produce contenido exhaustivo aunque sea muy extenso. No pongas mensajes de truncamiento ni cierres prematuramente.`;

const GEMINI_USER_PROMPT =
  "Genera el apunte de cátedra exhaustivo completo de esta grabación, cronológico y en bloques de 10-15 minutos. Está prohibido resumir u omitir contenido. Incluye todas las explicaciones, definiciones, ecuaciones paso a paso, convenciones de signos, ejercicios resueltos completos y, si corresponde a video, la descripción detallada de toda la pizarra, diapositivas y diagramas visibles.";

const GEMINI_CONTINUE_PROMPT =
  "Tu respuesta anterior se cortó por el límite de salida. Continúa EXACTAMENTE desde la última palabra que escribiste, sin repetir nada, sin introducción y sin reiniciar el índice. Mantén el mismo formato, cronología y nivel de detalle exhaustivo hasta cubrir el final de la grabación.";

class MediaError extends Error {
  readonly status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = "MediaError";
    this.status = status;
  }
}

function formatClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function runProcess(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(stderr.slice(-4000) || `Proceso terminado con código ${code}`)
        );
    });
  });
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

async function splitMp3(inputPath: string, workDir: string): Promise<string[]> {
  if (!ffmpegPath) throw new Error("No se pudo localizar FFmpeg.");
  const pattern = path.join(workDir, "part-%03d.mp3");
  // Mono 16 kHz a 48 kbps es lo que Whisper usa internamente: fragmentos de ~3,6 MB por cada 10 min.
  await runProcess(ffmpegPath, [
    "-y",
    "-i",
    inputPath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-b:a",
    "48k",
    "-f",
    "segment",
    "-segment_time",
    String(SEGMENT_SECONDS),
    "-reset_timestamps",
    "1",
    pattern,
  ]);
  const names = (await readdir(workDir))
    .filter((name) => /^part-\d{3}\.mp3$/.test(name))
    .sort();
  return names.map((name) => path.join(workDir, name));
}

async function groqTranscribeFile(
  apiKey: string,
  filePath: string,
  offsetSeconds: number
): Promise<string> {
  const { readFile } = await import("node:fs/promises");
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
      segments?: Array<{ start?: number; end?: number; text?: string }>;
    };

    if (payload.segments?.length) {
      // Los tiempos de Whisper son relativos al fragmento: se suma el desplazamiento para que sean absolutos.
      return payload.segments
        .map((segment) => {
          const start = offsetSeconds + (segment.start ?? 0);
          const end = Math.max(start, offsetSeconds + (segment.end ?? 0));
          return `[${formatClock(start)}-${formatClock(end)}] ${segment.text?.trim() ?? ""}`;
        })
        .join("\n");
    }
    return payload.text?.trim() ?? "";
  }

  throw new MediaError("No se pudo completar la transcripción en Groq Whisper.", 502);
}

function buildGroqFragmentSystemPrompt(
  fragmentNumber: number,
  totalFragments: number,
  startSeconds: number,
  endSeconds: number
): string {
  return [
    EXTRACTION_SYSTEM_PROMPT,
    "",
    `CONTEXTO DE ESTE FRAGMENTO: es la parte ${fragmentNumber} de ${totalFragments} de la misma clase, del minuto ${Math.floor(startSeconds / 60)} al ${Math.ceil(endSeconds / 60)}.`,
    "- Redacta SOLO el desarrollo de este fragmento: no escribas índice general, título principal, introducción ni conclusión de la clase completa.",
    "- No uses encabezados de nivel 1 ni 2 (ya los agrega el sistema); usa nivel 3 (###) o inferior.",
    "- Usa los tiempos [mm:ss] de la transcripción para ubicar cada tema dentro del bloque.",
    "- Si el fragmento empieza o termina en medio de una explicación, ejercicio o ecuación, transcríbela tal cual está sin completarla ni inventar lo que falta.",
    "- No repitas contenido del fragmento anterior; el contexto previo es solo para mantener la continuidad.",
  ].join("\n");
}

function buildGroqFragmentUserPrompt(
  transcript: string,
  previousTail: string
): string {
  const parts: string[] = [];
  if (previousTail.trim()) {
    parts.push(
      "Final del apunte del fragmento anterior (solo para continuidad, NO lo repitas):",
      "<<<",
      previousTail.trim(),
      ">>>",
      ""
    );
  }
  parts.push(
    "Convierte la transcripción siguiente en el apunte exhaustivo completo de este fragmento. No omitas contenido:",
    "",
    transcript
  );
  return parts.join("\n");
}

async function processWithGroq(
  inputPath: string,
  workDir: string,
  originalName: string
): Promise<{ markdown: string; fragments: number }> {
  const groqKey = getGroqApiKey();
  if (!groqKey) {
    throw new MediaError("Falta configurar GROQ_API_KEY en el archivo .env.", 400);
  }

  const parts = await splitMp3(inputPath, workDir);
  if (parts.length === 0) {
    throw new Error("FFmpeg no pudo generar fragmentos transcribibles.");
  }

  const blocks: string[] = [];
  const indexLines: string[] = [];
  let previousTail = "";

  for (let index = 0; index < parts.length; index++) {
    const startSeconds = index * SEGMENT_SECONDS;
    const endSeconds = startSeconds + SEGMENT_SECONDS;
    const heading = `Bloque ${index + 1} — minutos ${Math.floor(startSeconds / 60)} a ${Math.floor(endSeconds / 60)}`;
    indexLines.push(`- ${heading}`);

    const transcript = await groqTranscribeFile(groqKey, parts[index], startSeconds);

    if (!transcript.trim()) {
      blocks.push(`## ${heading}\n\n[inaudible o sin voz en este tramo]`);
    } else {
      const result = await generateWithRouter({
        provider: "groq",
        model: GROQ_STRUCTURE_MODEL,
        systemPrompt: buildGroqFragmentSystemPrompt(
          index + 1,
          parts.length,
          startSeconds,
          endSeconds
        ),
        userPrompt: buildGroqFragmentUserPrompt(transcript, previousTail),
        temperature: 0.2,
        maxOutputTokens: GROQ_FRAGMENT_MAX_OUTPUT_TOKENS,
      });
      blocks.push(`## ${heading}\n\n${result.content.trim()}`);
      previousTail = result.content.slice(-GROQ_CONTEXT_TAIL_CHARS);
    }

    // Se libera disco a medida que cada fragmento ya fue transcripto.
    await rm(parts[index], { force: true }).catch(() => undefined);
  }

  const title = path.basename(originalName, path.extname(originalName));
  const markdown = [
    `# Apunte exhaustivo — ${title}`,
    "",
    "## Índice cronológico",
    ...indexLines,
    "",
    blocks.join("\n\n"),
  ].join("\n");

  return { markdown, fragments: parts.length };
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
          systemInstruction: EXTRACTION_SYSTEM_PROMPT,
          temperature: 0.2,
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

async function processWithGemini(
  filePath: string,
  mimeType: string,
  fileName: string
): Promise<{ markdown: string; fragments: number }> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new MediaError("Falta configurar GEMINI_API_KEY en el archivo .env.", 400);
  }

  const ai = new GoogleGenAI({ apiKey });
  const uploaded = await ai.files.upload({
    file: filePath,
    config: { mimeType, displayName: fileName },
  });

  if (!uploaded.name) {
    throw new Error("Gemini no devolvió el identificador del archivo subido.");
  }

  try {
    let current = uploaded;
    const deadline = Date.now() + GEMINI_ACTIVE_TIMEOUT_MS;
    while (current.state === FileState.PROCESSING && Date.now() < deadline) {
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

    const contents: Content[] = [
      {
        role: "user",
        parts: [{ fileData: { fileUri, mimeType } }, { text: GEMINI_USER_PROMPT }],
      },
    ];

    const outputCap = { value: MAX_OUTPUT_TOKENS_REQUEST };
    let markdown = "";
    let rounds = 0;

    // Si la salida llega al tope de tokens, se pide continuar donde quedó para no recortar el apunte.
    for (let round = 0; round <= GEMINI_MAX_CONTINUATIONS; round++) {
      const response = await generateGeminiChunk(ai, contents, outputCap);
      const chunk = response.text ?? "";
      if (!chunk.trim()) {
        if (round === 0) throw new Error("Gemini devolvió una respuesta vacía.");
        break;
      }

      markdown += chunk;
      rounds = round + 1;

      const finishReason = response.candidates?.[0]?.finishReason;
      if (finishReason !== FinishReason.MAX_TOKENS) break;

      contents.push(
        { role: "model", parts: [{ text: chunk }] },
        { role: "user", parts: [{ text: GEMINI_CONTINUE_PROMPT }] }
      );
    }

    return { markdown: markdown.trim(), fragments: rounds };
  } finally {
    await ai.files.delete({ name: uploaded.name }).catch(() => undefined);
  }
}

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
  if (provider === "groq" && extension !== ".mp3") {
    return jsonError("Groq/Whisper solo acepta archivos .mp3 en este flujo.", 400);
  }

  await cleanupStaleTempDirs();

  const workDir = await mkdtemp(path.join(tmpdir(), TEMP_DIR_PREFIX));
  const inputPath = path.join(workDir, `${randomUUID()}${extension}`);

  try {
    await saveRequestBodyToDisk(request, inputPath);

    const result =
      provider === "gemini"
        ? await processWithGemini(
            inputPath,
            extension === ".mp4" ? "video/mp4" : "audio/mpeg",
            fileName
          )
        : await processWithGroq(inputPath, workDir, fileName);

    const markdown = result.markdown;
    if (!markdown.trim()) {
      throw new Error("El procesamiento no produjo contenido Markdown.");
    }

    await db
      .update(classes)
      .set({
        rawGeminiMd: markdown,
        status: classRow.synthesizedMd ? classRow.status : "ingested",
        lastError: null,
        updatedAt: new Date(),
      })
      .where(eq(classes.id, classId));

    return jsonOk({
      ok: true,
      classId,
      provider,
      markdown,
      fileName,
      characters: markdown.length,
      fragments: result.fragments,
    });
  } catch (error) {
    let message =
      error instanceof Error ? error.message : "Error procesando el archivo multimedia.";
    let status = 500;

    if (error instanceof MediaError) {
      status = error.status;
    } else if (error instanceof LlmRouterError) {
      message = error.userMessage;
      status = error.status >= 400 && error.status < 600 ? error.status : 502;
    }

    await db
      .update(classes)
      .set({
        lastError: message,
        status: classRow.synthesizedMd ? classRow.status : "error",
        updatedAt: new Date(),
      })
      .where(eq(classes.id, classId));

    return jsonError(message, status);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
