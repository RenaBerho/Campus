import { promises as fs } from "node:fs";
import path from "node:path";
import {
  compressAudioToMp3,
  compressVideo,
  decodeToFloat32,
  splitMedia,
} from "./ffmpeg";
import {
  GEMINI_SEGMENT_SECONDS,
  transcribeSegmentsWithGemini,
} from "./gemini-video";
import { transcribeWithGroq } from "./groq-whisper";
import { transcribeWithLocalWhisper } from "./whisper-local";

export type MediaEngine = "whisper-base" | "whisper-small" | "groq" | "gemini";

export const MEDIA_ENGINES: readonly MediaEngine[] = [
  "whisper-base",
  "whisper-small",
  "groq",
  "gemini",
];

export type PhaseEmitter = (
  phase: string,
  message: string,
  percent?: number
) => void;

export interface TranscriptionParams {
  /** Archivo subido, ya guardado dentro de workDir. */
  inputPath: string;
  fileName: string;
  engine: MediaEngine;
  compress: boolean;
  /** Directorio temporal del trabajo: la ruta que llama lo borra al terminar. */
  workDir: string;
  emit: PhaseEmitter;
}

export interface TranscriptionResult {
  /** Transcripción literal con marcas [mm:ss]. Nunca resumida. */
  markdown: string;
  parts: number;
}

/** Emite solo cuando el porcentaje cambia, para no saturar el stream. */
function progressEmitter(emit: PhaseEmitter, phase: string, message: string) {
  let last = -1;
  return (percent: number) => {
    if (percent === last) return;
    last = percent;
    emit(phase, message, percent);
  };
}

export async function runTranscription(
  params: TranscriptionParams
): Promise<TranscriptionResult> {
  const { inputPath, fileName, engine, compress, workDir, emit } = params;
  const ext = path.extname(fileName).toLowerCase();
  const isVideo = ext === ".mp4";

  // ───────────────────────── Whisper local ─────────────────────────
  if (engine === "whisper-base" || engine === "whisper-small") {
    // Se decodifica el original directo a PCM 16 kHz: comprimir antes solo sumaría una
    // segunda pérdida de calidad y Whisper necesita PCM de todas formas.
    if (compress) {
      emit(
        "decoding",
        "Whisper local usa el audio original: no hace falta comprimir. Decodificando audio..."
      );
    } else {
      emit("decoding", "Decodificando audio a 16 kHz...");
    }
    const rawPath = path.join(workDir, "audio.f32");
    await decodeToFloat32(
      inputPath,
      rawPath,
      progressEmitter(emit, "decoding", "Decodificando audio...")
    );
    return transcribeWithLocalWhisper({
      rawF32Path: rawPath,
      size: engine === "whisper-small" ? "small" : "base",
      onPhase: (message, percent) => emit("transcribing", message, percent),
    });
  }

  // ───────────────────────── Groq (solo audio) ─────────────────────────
  if (engine === "groq") {
    let audioPath = inputPath;
    // Un MP4 siempre se reduce a su audio (el MP4 completo no entra en el límite de Groq).
    if (isVideo || compress) {
      audioPath = path.join(workDir, "audio-32k.mp3");
      await compressAudioToMp3(
        inputPath,
        audioPath,
        progressEmitter(emit, "compressing", "Comprimiendo archivo...")
      );
      await fs.rm(inputPath, { force: true });
    }
    return transcribeWithGroq({
      audioPath,
      workDir,
      onPhase: (message, percent) => emit("transcribing", message, percent),
    });
  }

  // ───────────────────────── Gemini (video o audio) ─────────────────────────
  const kind = isVideo ? "video" : "audio";
  const segmentExt: "mp4" | "mp3" = isVideo ? "mp4" : "mp3";
  let source = inputPath;

  if (compress) {
    source = path.join(workDir, `compressed.${segmentExt}`);
    const onProgress = progressEmitter(emit, "compressing", "Comprimiendo archivo...");
    if (isVideo) {
      await compressVideo(inputPath, source, onProgress);
    } else {
      await compressAudioToMp3(inputPath, source, onProgress);
    }
    await fs.rm(inputPath, { force: true });
  }

  emit("splitting", "Dividiendo en tramos de 30 minutos...");
  const files = await splitMedia(
    source,
    workDir,
    GEMINI_SEGMENT_SECONDS,
    segmentExt
  );

  return transcribeSegmentsWithGemini({
    files,
    kind,
    onPhase: (message, percent) => emit("transcribing", message, percent),
  });
}