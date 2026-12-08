import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { eq } from "drizzle-orm";
import ffmpegPath from "ffmpeg-static";
import { GoogleGenAI, FileState } from "@google/genai";
import type { NextRequest } from "next/server";
import { db } from "@/db";
import { classes } from "@/db/schema";
import { getGeminiApiKey, getGroqApiKey } from "@/lib/env";
import { jsonError, jsonOk, parsePositiveIntId } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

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

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
      else reject(new Error(stderr.slice(-4000) || `Proceso terminado con código ${code}`));
    });
  });
}

async function splitMp3(inputPath: string, workDir: string): Promise<string[]> {
  if (!ffmpegPath) throw new Error("No se pudo localizar FFmpeg.");
  const pattern = path.join(workDir, "part-%03d.mp3");
  await runProcess(ffmpegPath, [
    "-y",
    "-i",
    inputPath,
    "-f",
    "segment",
    "-segment_time",
    "540",
    "-c",
    "copy",
    pattern,
  ]);
  const { readdir } = await import("node:fs/promises");
  const names = (await readdir(workDir))
    .filter((name) => /^part-\d{3}\.mp3$/.test(name))
    .sort();
  return names.map((name) => path.join(workDir, name));
}

async function groqTranscribeFile(apiKey: string, filePath: string, mimeType: string) {
  const bytes = await import("node:fs/promises").then((fs) => fs.readFile(filePath));
  const form = new FormData();
  form.append(
    "file",
    new Blob([bytes], { type: mimeType }),
    path.basename(filePath)
  );
  form.append("model", "whisper-large-v3-turbo");
  form.append("response_format", "verbose_json");
  form.append("temperature", "0");

  const response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`Groq Whisper (${response.status}): ${raw.slice(0, 2000)}`);
  }
  const payload = JSON.parse(raw) as {
    text?: string;
    segments?: Array<{ start?: number; end?: number; text?: string }>;
  };
  if (payload.segments?.length) {
    return payload.segments
      .map((segment) => {
        const start = Math.max(0, Math.round(segment.start ?? 0));
        const end = Math.max(start, Math.round(segment.end ?? start));
        return `[${String(Math.floor(start / 60)).padStart(2, "0")}:${String(start % 60).padStart(2, "0")}-${String(Math.floor(end / 60)).padStart(2, "0")}:${String(end % 60).padStart(2, "0")}] ${segment.text?.trim() ?? ""}`;
      })
      .join("\n");
  }
  return payload.text?.trim() ?? "";
}

async function groqStructure(apiKey: string, transcript: string): Promise<string> {
  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/gpt-oss-120b",
      messages: [
        { role: "system", content: EXTRACTION_SYSTEM_PROMPT },
        {
          role: "user",
          content:
            `Convierte la transcripción siguiente en el apunte exhaustivo completo. No omitas contenido:\n\n${transcript}`,
        },
      ],
      temperature: 0.2,
      max_completion_tokens: 65536,
    }),
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`Groq estructura (${response.status}): ${raw.slice(0, 2000)}`);
  const payload = JSON.parse(raw) as { choices?: Array<{ message?: { content?: string } }> };
  const text = payload.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error("Groq devolvió una respuesta vacía al estructurar el apunte.");
  return text;
}

async function processWithGemini(filePath: string, mimeType: string, fileName: string) {
  const apiKey = getGeminiApiKey();
  if (!apiKey) throw new Error("Falta configurar GEMINI_API_KEY en el archivo .env.");

  const ai = new GoogleGenAI({ apiKey });
  const uploaded = await ai.files.upload({
    file: filePath,
    config: { mimeType, displayName: fileName },
  });

  if (!uploaded.name) throw new Error("Gemini no devolvió el identificador del archivo subido.");

  let current = uploaded;
  const deadline = Date.now() + 45 * 60 * 1000;
  while (current.state === FileState.PROCESSING && Date.now() < deadline) {
    await sleep(5000);
    current = await ai.files.get({ name: uploaded.name });
  }
  if (current.state !== FileState.ACTIVE) {
    if (current.state === FileState.FAILED) {
      throw new Error("Gemini reportó FAILED al procesar el archivo multimedia.");
    }
    throw new Error("El archivo no alcanzó el estado ACTIVE de Gemini dentro del tiempo límite.");
  }

  try {
    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: [
        {
          role: "user",
          parts: [
            { fileData: { fileUri: uploaded.uri, mimeType } },
            {
              text:
                "Genera el apunte de cátedra exhaustivo completo de esta grabación, cronológico y en bloques de 10-15 minutos. Está prohibido resumir u omitir contenido. Incluye todas las explicaciones, definiciones, ecuaciones paso a paso, convenciones de signos, ejercicios resueltos completos y, si corresponde a video, la descripción detallada de toda la pizarra, diapositivas y diagramas visibles.",
            },
          ],
        },
      ],
      config: {
        systemInstruction: EXTRACTION_SYSTEM_PROMPT,
        temperature: 0.2,
        maxOutputTokens: 65536,
      },
    });

    const text = response.text?.trim();
    if (!text) throw new Error("Gemini devolvió una respuesta vacía.");
    return text;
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
    .select({ id: classes.id })
    .from(classes)
    .where(eq(classes.id, classId));
  if (!classRow) return jsonError("Clase no encontrada.", 404);

  const form = await request.formData();
  const file = form.get("file");
  const provider = form.get("provider");
  if (!(file instanceof Blob) || typeof (file as File).name !== "string") {
    return jsonError("Debes adjuntar un archivo .mp4 o .mp3.", 400);
  }
  if (provider !== "gemini" && provider !== "groq") {
    return jsonError("Proveedor multimedia inválido.", 400);
  }

  const mediaFile = file as File;
  const extension = path.extname(mediaFile.name).toLowerCase();
  if (extension !== ".mp3" && extension !== ".mp4") {
    return jsonError("Solo se permiten archivos .mp3 y .mp4.", 400);
  }
  if (provider === "groq" && extension !== ".mp3") {
    return jsonError("Groq/Whisper solo acepta archivos .mp3 en este flujo.", 400);
  }

  const workDir = await mkdtemp(path.join(tmpdir(), "ivancampus-media-"));
  const inputPath = path.join(workDir, `${randomUUID()}${extension}`);

  try {
    await writeFile(inputPath, Buffer.from(await mediaFile.arrayBuffer()));

    let markdown: string;
    if (provider === "gemini") {
      markdown = await processWithGemini(
        inputPath,
        extension === ".mp4" ? "video/mp4" : "audio/mpeg",
        mediaFile.name
      );
    } else {
      const groqKey = getGroqApiKey();
      if (!groqKey) {
        throw new Error("Falta configurar GROQ_API_KEY en el archivo .env.");
      }

      const parts = await splitMp3(inputPath, workDir);
      if (parts.length === 0) {
        throw new Error("FFmpeg no pudo generar fragmentos transcribibles.");
      }

      const transcriptParts: string[] = [];
      let offsetSeconds = 0;
      for (let index = 0; index < parts.length; index++) {
        const text = await groqTranscribeFile(groqKey, parts[index], "audio/mpeg");
        transcriptParts.push(`\n## Fragmento ${index + 1} (desde ${Math.floor(offsetSeconds / 60)} minutos)\n${text}`);
        offsetSeconds += 9 * 60;
      }

      markdown = await groqStructure(groqKey, transcriptParts.join("\n"));
    }

    if (!markdown.trim()) {
      throw new Error("El procesamiento no produjo contenido Markdown.");
    }

    await db
      .update(classes)
      .set({
        rawGeminiMd: markdown,
        status: "ingested",
        lastError: null,
        updatedAt: new Date(),
      })
      .where(eq(classes.id, classId));

    return jsonOk({
      ok: true,
      classId,
      provider,
      markdown,
      fileName: mediaFile.name,
      characters: markdown.length,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Error procesando el archivo multimedia.";
    await db
      .update(classes)
      .set({ lastError: message, status: "error", updatedAt: new Date() })
      .where(eq(classes.id, classId));
    return jsonError(message, 500);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
