import { promises as fs } from "node:fs";
import path from "node:path";
import { formatTimestamp } from "./transcript-format";

export type WhisperSize = "base" | "small";

const MODEL_IDS: Record<WhisperSize, string> = {
  base: "Xenova/whisper-base",
  small: "Xenova/whisper-small",
};

const SAMPLE_RATE = 16_000;
/** El audio se procesa en ventanas para no cargar horas de PCM en memoria. */
const WINDOW_SECONDS = 10 * 60;
/** El corte de cada ventana se busca en el tramo más silencioso de los últimos segundos. */
const SEARCH_BACK_SECONDS = 20;

interface AsrChunk {
  text: string;
  timestamp: [number, number | null];
}

interface AsrOutput {
  text: string;
  chunks?: AsrChunk[];
}

type AsrPipeline = (
  audio: Float32Array,
  options: Record<string, unknown>
) => Promise<AsrOutput | AsrOutput[]>;

const pipelineCache = new Map<WhisperSize, Promise<AsrPipeline>>();

async function loadPipeline(
  size: WhisperSize,
  onPhase: (message: string, percent?: number) => void
): Promise<AsrPipeline> {
  const cached = pipelineCache.get(size);
  if (cached) return cached;

  const loading = (async () => {
    const transformers = await import("@huggingface/transformers");
    // Los modelos se descargan una sola vez y quedan en ./data/whisper-models.
    transformers.env.cacheDir = path.join(
      process.cwd(),
      "data",
      "whisper-models"
    );

    let lastReported = -10;
    const create = transformers.pipeline as unknown as (
      task: string,
      model: string,
      options?: Record<string, unknown>
    ) => Promise<unknown>;

    const asr = await create("automatic-speech-recognition", MODEL_IDS[size], {
      dtype: "q8",
      progress_callback: (info: { status?: string; progress?: number }) => {
        if (
          info.status === "progress" &&
          typeof info.progress === "number" &&
          info.progress - lastReported >= 5
        ) {
          lastReported = info.progress;
          onPhase(
            "Descargando modelo Whisper (solo la primera vez)...",
            Math.round(info.progress)
          );
        }
      },
    });
    return asr as AsrPipeline;
  })();

  pipelineCache.set(size, loading);
  loading.catch(() => pipelineCache.delete(size));
  return loading;
}

async function readSamples(
  handle: fs.FileHandle,
  startSample: number,
  count: number
): Promise<Float32Array> {
  const buffer = Buffer.alloc(count * 4);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, startSample * 4);
  const usableBytes = bytesRead - (bytesRead % 4);
  // slice() copia a un ArrayBuffer propio y alineado.
  const aligned = buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + usableBytes
  ) as ArrayBuffer;
  return new Float32Array(aligned);
}

/** Índice (en muestras) del frame más silencioso dentro de los últimos segundos de la ventana. */
function findQuietCut(samples: Float32Array): number {
  const frame = Math.floor(SAMPLE_RATE * 0.25);
  const searchStart = Math.max(
    Math.floor(samples.length / 2),
    samples.length - SEARCH_BACK_SECONDS * SAMPLE_RATE
  );
  let bestIndex = samples.length;
  let bestEnergy = Number.POSITIVE_INFINITY;

  for (let start = searchStart; start + frame <= samples.length; start += frame) {
    let energy = 0;
    for (let i = start; i < start + frame; i++) {
      const value = samples[i];
      energy += value * value;
    }
    if (energy < bestEnergy) {
      bestEnergy = energy;
      bestIndex = start + Math.floor(frame / 2);
    }
  }
  return bestIndex;
}

/**
 * Transcripción 100 % local y literal. No usa ningún LLM: cada segmento que devuelve Whisper
 * se escribe tal cual con su marca [mm:ss]. No hay cuotas, ni límite de tokens, ni de tamaño.
 */
export async function transcribeWithLocalWhisper(params: {
  /** PCM float32 LE, mono, 16 kHz (salida de decodeToFloat32). */
  rawF32Path: string;
  size: WhisperSize;
  language?: string;
  onPhase: (message: string, percent?: number) => void;
}): Promise<{ markdown: string; parts: number }> {
  const { rawF32Path, size, onPhase } = params;
  const language = params.language ?? "spanish";

  const stat = await fs.stat(rawF32Path);
  const totalSamples = Math.floor(stat.size / 4);
  if (totalSamples === 0) {
    throw new Error("El audio decodificado está vacío.");
  }

  onPhase(`Cargando Whisper ${size}...`);
  const asr = await loadPipeline(size, onPhase);

  const approxWindows = Math.max(
    1,
    Math.ceil(totalSamples / (WINDOW_SECONDS * SAMPLE_RATE))
  );
  const lines: string[] = [];
  const handle = await fs.open(rawF32Path, "r");
  let cursor = 0;
  let windowIndex = 0;

  try {
    while (cursor < totalSamples) {
      const count = Math.min(WINDOW_SECONDS * SAMPLE_RATE, totalSamples - cursor);
      const samples = await readSamples(handle, cursor, count);
      if (samples.length === 0) break;

      const isLast = cursor + count >= totalSamples;
      const usable = isLast ? samples.length : findQuietCut(samples);
      const offsetSeconds = cursor / SAMPLE_RATE;
      windowIndex += 1;

      onPhase(
        `Transcribiendo con Whisper ${size} (bloque ${windowIndex} de ~${approxWindows})...`,
        Math.round((cursor / totalSamples) * 100)
      );

      const raw = await asr(samples.subarray(0, usable), {
        language,
        task: "transcribe",
        chunk_length_s: 30,
        stride_length_s: 5,
        return_timestamps: true,
      });
      const output = Array.isArray(raw) ? raw[0] : raw;

      if (output.chunks && output.chunks.length > 0) {
        for (const chunk of output.chunks) {
          const text = chunk.text.trim();
          if (!text) continue;
          const start =
            Array.isArray(chunk.timestamp) && typeof chunk.timestamp[0] === "number"
              ? chunk.timestamp[0]
              : 0;
          lines.push(`${formatTimestamp(offsetSeconds + start)} ${text}`);
        }
      } else if (output.text?.trim()) {
        lines.push(`${formatTimestamp(offsetSeconds)} ${output.text.trim()}`);
      }

      cursor += usable;
    }
  } finally {
    await handle.close();
  }

  return { markdown: lines.join("\n\n"), parts: windowIndex };
}