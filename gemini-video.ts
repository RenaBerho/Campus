import {
  GoogleGenAI,
  createPartFromUri,
  type Content,
} from "@google/genai";
import { getGeminiApiKey } from "@/lib/env";
import { offsetTimestamps } from "./transcript-format";

export const GEMINI_MEDIA_MODEL = "gemini-2.5-flash";
/** Cada tramo se sube y se transcribe por separado (00:00-30:00, 30:00-60:00, ...). */
export const GEMINI_SEGMENT_SECONDS = 30 * 60;

const MAX_OUTPUT_TOKENS = 65_536;
const MAX_CONTINUATIONS = 3;
const FILE_READY_TIMEOUT_MS = 10 * 60 * 1000;

const SYSTEM_INSTRUCTION =
  "Sos un transcriptor literal. Nunca resumís, sintetizás, parafraseás, corregís el estilo ni omitís contenido.";

function buildPrompt(kind: "video" | "audio"): string {
  const base = [
    "Transcribí de forma LITERAL, TEXTUAL y COMPLETA, palabra por palabra, todo lo que se dice en este tramo de la clase.",
    "PROHIBIDO resumir, sintetizar, parafrasear, ordenar ideas u omitir explicaciones, ejemplos, desarrollos, preguntas de alumnos o digresiones.",
    "Formato: un párrafo por intervención, cada uno precedido de una marca de tiempo [mm:ss] relativa al inicio de ESTE tramo (el tramo empieza en [00:00]). Poné una marca nueva cada 15 a 30 segundos aproximadamente, o cuando cambie el hablante o el tema.",
    "Si se distinguen varias voces, indicá 'Docente:' o 'Alumno:' al comienzo del párrafo.",
  ];
  if (kind === "video") {
    base.push(
      "Contenido visual: cuando el docente escriba o proyecte ecuaciones, fórmulas, gráficos, diagramas, código o texto en el pizarrón o en las diapositivas, transcribilo textualmente en una línea aparte con el formato `[mm:ss] [PIZARRÓN/DIAPOSITIVA]: ...`. Escribí las ecuaciones en LaTeX entre signos $. De los gráficos describí ejes, curvas y valores visibles, sin interpretarlos."
    );
  }
  base.push(
    "Devolvé únicamente la transcripción, sin introducción, sin comentarios y sin encabezados."
  );
  return base.join("\n");
}

const CONTINUE_PROMPT =
  "Continuá la transcripción literal exactamente desde donde se cortó, sin repetir nada de lo anterior y con el mismo formato.";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function statusOf(error: unknown): number | undefined {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}

async function withRetry<T>(task: () => Promise<T>): Promise<T> {
  const attempts = 4;
  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      const status = statusOf(error);
      const retriable = status === 429 || status === 503 || status === 500;
      if (!retriable || attempt >= attempts) throw error;
      await sleep(attempt * 15_000);
    }
  }
}

async function waitUntilActive(
  ai: GoogleGenAI,
  name: string
): Promise<{ uri: string; mimeType: string }> {
  const deadline = Date.now() + FILE_READY_TIMEOUT_MS;
  for (;;) {
    const file = await ai.files.get({ name });
    const state = String(file.state ?? "");
    if (state === "ACTIVE" && file.uri && file.mimeType) {
      return { uri: file.uri, mimeType: file.mimeType };
    }
    if (state === "FAILED") {
      throw new Error("Gemini no pudo procesar el archivo subido (estado FAILED).");
    }
    if (Date.now() > deadline) {
      throw new Error("Gemini tardó demasiado en procesar el archivo subido.");
    }
    await sleep(4_000);
  }
}

async function transcribeSegment(
  ai: GoogleGenAI,
  filePath: string,
  kind: "video" | "audio"
): Promise<string> {
  const mimeType = kind === "video" ? "video/mp4" : "audio/mpeg";
  const uploaded = await ai.files.upload({ file: filePath, config: { mimeType } });
  if (!uploaded.name) {
    throw new Error("La File API de Gemini no devolvió un identificador de archivo.");
  }

  try {
    const ready = await waitUntilActive(ai, uploaded.name);
    const userParts = [
      createPartFromUri(ready.uri, ready.mimeType),
      { text: buildPrompt(kind) },
    ];

    let contents: Content[] = [{ role: "user", parts: userParts }];
    let accumulated = "";

    for (let round = 0; round <= MAX_CONTINUATIONS; round++) {
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: GEMINI_MEDIA_MODEL,
          contents,
          config: {
            temperature: 0.1,
            maxOutputTokens: MAX_OUTPUT_TOKENS,
            systemInstruction: SYSTEM_INSTRUCTION,
          },
        })
      );

      const piece = response.text ?? "";
      const finishReason = String(response.candidates?.[0]?.finishReason ?? "");

      if (!piece.trim() && finishReason !== "MAX_TOKENS") {
        throw new Error(
          `Gemini no devolvió texto para este tramo (motivo: ${finishReason || "desconocido"}).`
        );
      }

      accumulated += (accumulated ? "\n" : "") + piece.trim();

      if (finishReason !== "MAX_TOKENS") break;

      // Salida cortada por tokens: se pide continuar en vez de dar por buena una transcripción truncada.
      contents = [
        { role: "user", parts: userParts },
        { role: "model", parts: [{ text: accumulated }] },
        { role: "user", parts: [{ text: CONTINUE_PROMPT }] },
      ];
    }

    return accumulated;
  } finally {
    await ai.files.delete({ name: uploaded.name }).catch(() => undefined);
  }
}

/**
 * Transcribe una lista de tramos (cada uno de ~30 min) en orden y los une.
 * Las marcas de tiempo de cada tramo se desplazan para quedar absolutas respecto de la clase.
 */
export async function transcribeSegmentsWithGemini(params: {
  files: string[];
  kind: "video" | "audio";
  onPhase: (message: string, percent?: number) => void;
}): Promise<{ markdown: string; parts: number }> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error("Falta GEMINI_API_KEY en el archivo .env.");
  }

  const ai = new GoogleGenAI({ apiKey });
  const pieces: string[] = [];

  for (let index = 0; index < params.files.length; index++) {
    const startMin = (index * GEMINI_SEGMENT_SECONDS) / 60;
    const endMin = ((index + 1) * GEMINI_SEGMENT_SECONDS) / 60;
    params.onPhase(
      `Transcribiendo con Gemini el tramo ${index + 1} de ${params.files.length} (${startMin}:00-${endMin}:00)...`,
      Math.round((index / params.files.length) * 100)
    );

    const text = await transcribeSegment(ai, params.files[index], params.kind);
    pieces.push(offsetTimestamps(text, index * GEMINI_SEGMENT_SECONDS));
  }

  return { markdown: pieces.join("\n\n"), parts: params.files.length };
}