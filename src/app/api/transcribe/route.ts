import { createWriteStream } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { NextRequest, NextResponse } from "next/server";
import { getGeminiApiKey, getGroqApiKey } from "@/lib/env";
import { createWorkDir, removeWorkDir } from "@/lib/media/ffmpeg";
import {
  MEDIA_ENGINES,
  runTranscription,
  type MediaEngine,
} from "@/lib/media/pipeline";



type StreamEvent =
  | { type: "phase"; phase: string; message: string; percent?: number }
  | { type: "ping" }
  | { type: "done"; characters: number; parts: number }
  | { type: "error"; message: string; status: number };

const globalState = globalThis as unknown as { __campusTranscribeBusy?: boolean };

function jsonError(message: string, status: number) {
  return NextResponse.json({ error: message }, { status });
}

/**
 * Guarda el .md literal como base de la clase reutilizando el PATCH que ya usa la UI
 * (campo rawGeminiMd). Si preferís escribir directo con Drizzle, reemplazá solo esta función.
 */
async function saveLiteralTranscript(
  origin: string,
  classId: number,
  markdown: string
): Promise<void> {
  const response = await fetch(`${origin}/api/classes/${classId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rawGeminiMd: markdown }),
  });
  if (!response.ok) {
    throw new Error(
      `La transcripción terminó pero no se pudo guardar en SQLite (HTTP ${response.status}).`
    );
  }
}

/**
 * POST /api/transcribe?classId=1&engine=whisper-small&fileName=clase.mp4&compress=1
 * Cuerpo: el archivo .mp3/.mp4 crudo (application/octet-stream).
 * Respuesta: stream NDJSON con eventos phase / ping / done / error.
 */
export async function POST(request: NextRequest) {
  const url = new URL(request.url);
  const classId = Number(url.searchParams.get("classId"));
  const engine = url.searchParams.get("engine") as MediaEngine | null;
  const fileName = path.basename(url.searchParams.get("fileName") ?? "");
  const compress = url.searchParams.get("compress") !== "0";
  const ext = path.extname(fileName).toLowerCase();

  if (!Number.isInteger(classId) || classId <= 0) {
    return jsonError("Falta un classId válido.", 400);
  }
  if (!engine || !MEDIA_ENGINES.includes(engine)) {
    return jsonError("Motor de transcripción inválido.", 400);
  }
  if (ext !== ".mp3" && ext !== ".mp4") {
    return jsonError("Solo se permiten archivos .mp3 y .mp4.", 400);
  }
  if (engine === "groq" && !getGroqApiKey()) {
    return jsonError("Falta GROQ_API_KEY en el archivo .env.", 400);
  }
  if (engine === "gemini" && !getGeminiApiKey()) {
    return jsonError("Falta GEMINI_API_KEY en el archivo .env.", 400);
  }
  if (!request.body) {
    return jsonError("La solicitud no incluye el archivo.", 400);
  }
  if (globalState.__campusTranscribeBusy) {
    return jsonError(
      "Ya hay una transcripción en curso. Esperá a que termine.",
      409
    );
  }

  globalState.__campusTranscribeBusy = true;
  let workDir: string | null = null;

  // 1) Recibir el archivo completo a disco (sin cargarlo en memoria).
  try {
    workDir = await createWorkDir();
    const inputPath = path.join(workDir, `input${ext}`);
    await streamPipeline(
      Readable.fromWeb(request.body as unknown as NodeReadableStream),
      createWriteStream(inputPath)
    );

    // 2) Procesar y emitir el progreso en vivo.
    const encoder = new TextEncoder();
    const origin = url.origin;
    const dir = workDir;
    let clientGone = false;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: StreamEvent) => {
          if (clientGone) return;
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          } catch {
            clientGone = true;
          }
        };
        const heartbeat = setInterval(() => send({ type: "ping" }), 15_000);

        try {
          const result = await runTranscription({
            inputPath,
            fileName,
            engine,
            compress,
            workDir: dir,
            emit: (phase, message, percent) =>
              send({ type: "phase", phase, message, percent }),
          });

          const markdown = result.markdown.trim();
          if (!markdown) {
            throw new Error(
              "La transcripción salió vacía. Revisá que el archivo tenga audio audible."
            );
          }

          send({ type: "phase", phase: "saving", message: "Guardando .md literal..." });
          await saveLiteralTranscript(origin, classId, `${markdown}\n`);

          // Fin del paso 1: NO se ejecuta ningún resumen ni síntesis automática.
          send({ type: "done", characters: markdown.length, parts: result.parts });
        } catch (error) {
          send({
            type: "error",
            message:
              error instanceof Error
                ? error.message
                : "Error inesperado al procesar el archivo.",
            status: 500,
          });
        } finally {
          clearInterval(heartbeat);
          await removeWorkDir(dir);
          globalState.__campusTranscribeBusy = false;
          try {
            controller.close();
          } catch {
            // El cliente ya cerró la conexión.
          }
        }
      },
      cancel() {
        // Si el navegador se desconecta, el trabajo sigue y guarda el resultado igual.
        clientGone = true;
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    if (workDir) await removeWorkDir(workDir);
    globalState.__campusTranscribeBusy = false;
    return jsonError(
      error instanceof Error
        ? `No se pudo recibir el archivo: ${error.message}`
        : "No se pudo recibir el archivo.",
      500
    );
  }
}
