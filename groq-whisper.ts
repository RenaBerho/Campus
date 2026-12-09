import { promises as fs } from "node:fs";
import { getGroqApiKey } from "@/lib/env";
import { probeDurationSeconds, splitMedia } from "./ffmpeg";
import { formatTimestamp } from "./transcript-format";

const ENDPOINT = "https://api.groq.com/openai/v1/audio/transcriptions";
const MODEL = "whisper-large-v3-turbo";

/** Groq rechaza archivos de más de ~25 MB en el plan gratuito. */
export const GROQ_MAX_BYTES = 24 * 1024 * 1024;
/** Tamaño máximo de cada bloque cuando hay que dividir. */
export const GROQ_BLOCK_SECONDS = 40 * 60;

const MAX_ATTEMPTS = 4;
/** Si Groq pide esperar más que esto (límite horario de audio), se corta con un mensaje claro. */
const MAX_WAIT_SECONDS = 120;

interface GroqSegment {
  start: number;
  end: number;
  text: string;
}

interface GroqVerboseResponse {
  text?: string;
  segments?: GroqSegment[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestBlock(
  apiKey: string,
  filePath: string,
  label: string
): Promise<GroqVerboseResponse> {
  const bytes = await fs.readFile(filePath);

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(bytes)], { type: "audio/mpeg" }),
      `${label}.mp3`
    );
    form.append("model", MODEL);
    form.append("response_format", "verbose_json");
    form.append("language", "es");
    form.append("temperature", "0");
    form.append("timestamp_granularities[]", "segment");

    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });

    if (response.ok) {
      return (await response.json()) as GroqVerboseResponse;
    }

    const retriable = response.status === 429 || response.status >= 500;
    if (retriable && attempt < MAX_ATTEMPTS) {
      const retryAfter = Number(response.headers.get("retry-after"));
      const waitSeconds =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter
          : 2 ** attempt * 2;
      if (waitSeconds > MAX_WAIT_SECONDS) {
        throw new Error(
          `Groq alcanzó su límite de audio y pide esperar ${Math.ceil(
            waitSeconds / 60
          )} min. Reintentá más tarde o usá Whisper Local, que no tiene cuotas.`
        );
      }
      await sleep(waitSeconds * 1000);
      continue;
    }

    const detail = (await response.text()).slice(0, 400);
    if (response.status === 401) {
      throw new Error("Groq rechazó la API key (401). Revisá GROQ_API_KEY.");
    }
    if (response.status === 413) {
      throw new Error(
        "Groq rechazó el bloque por tamaño (413). Activá la compresión automática."
      );
    }
    throw new Error(`Groq devolvió HTTP ${response.status}: ${detail}`);
  }

  throw new Error("Groq no respondió tras varios reintentos.");
}

function segmentsToLines(
  data: GroqVerboseResponse,
  offsetSeconds: number
): string[] {
  const lines: string[] = [];
  if (data.segments && data.segments.length > 0) {
    for (const segment of data.segments) {
      const text = segment.text.trim();
      if (!text) continue;
      lines.push(`${formatTimestamp(offsetSeconds + segment.start)} ${text}`);
    }
  } else if (data.text?.trim()) {
    lines.push(`${formatTimestamp(offsetSeconds)} ${data.text.trim()}`);
  }
  return lines;
}

/**
 * Transcribe un MP3 con Whisper de Groq. Si pesa más de 24 MB lo divide en bloques
 * (de 40 min como máximo, o menos si el bitrate lo exige) y concatena el texto literal
 * en orden. El texto NO pasa por ningún LLM.
 */
export async function transcribeWithGroq(params: {
  audioPath: string;
  workDir: string;
  onPhase: (message: string, percent?: number) => void;
}): Promise<{ markdown: string; parts: number }> {
  const apiKey = getGroqApiKey();
  if (!apiKey) {
    throw new Error("Falta GROQ_API_KEY en el archivo .env.");
  }

  const { audioPath, workDir, onPhase } = params;
  const { size } = await fs.stat(audioPath);

  let blocks: string[] = [audioPath];
  let blockSeconds = GROQ_BLOCK_SECONDS;

  if (size > GROQ_MAX_BYTES) {
    const duration = await probeDurationSeconds(audioPath);
    if (duration && duration > 0) {
      const bytesPerSecond = size / duration;
      const bySize = Math.floor((GROQ_MAX_BYTES * 0.92) / bytesPerSecond);
      blockSeconds = Math.max(60, Math.min(GROQ_BLOCK_SECONDS, bySize));
    }
    onPhase(
      `Dividiendo el audio en bloques de ${Math.round(blockSeconds / 60)} min...`
    );
    blocks = await splitMedia(audioPath, workDir, blockSeconds, "mp3");
  }

  const lines: string[] = [];
  for (let index = 0; index < blocks.length; index++) {
    onPhase(
      `Transcribiendo con Groq Whisper (bloque ${index + 1} de ${blocks.length})...`,
      Math.round((index / blocks.length) * 100)
    );
    const data = await requestBlock(apiKey, blocks[index], `bloque-${index + 1}`);
    lines.push(...segmentsToLines(data, index * blockSeconds));
  }

  return { markdown: lines.join("\n\n"), parts: blocks.length };
}