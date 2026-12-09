"use client";

import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Cpu,
  Download,
  ExternalLink,
  FileText,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Server,
  Sparkles,
  Trash2,
  Upload,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { LlmProviderId } from "@/lib/llm/types";
import type {
  CampusMaterialItem,
  ClassDetailResponse,
  HealthResponse,
} from "@/lib/types/ui";
import { MarkdownViewer } from "./MarkdownViewer";

interface ClassWorkspaceProps {
  classId: number;
  health: HealthResponse | null;
  onClassUpdated: () => Promise<void>;
  onOpenSessionModal: () => void;
}

type ActiveTab = "campus" | "gemini" | "synthesis";

type MediaStreamEvent =
  | { type: "phase"; phase: string; message: string; percent?: number }
  | { type: "ping" }
  | { type: "done"; characters: number; parts: number }
  | { type: "error"; message: string; status: number };

interface MediaUploadResult {
  status: number;
  finalEvent: MediaStreamEvent | null;
  errorBody: string;
}

/** Motores de transcripción del paso 1 (siempre literal, nunca resumen). */
type MediaEngine = "whisper-small" | "whisper-base" | "groq" | "gemini";

/** Modos de síntesis de la Fase 3 (paso opcional y manual). */
type SynthesisMode = "local" | "cloud-long" | "cloud-fast";
type SynthesisProvider = LlmProviderId | "ollama";

interface ModelChoice {
  id: string;
  label: string;
}

interface OllamaInfo {
  loading: boolean;
  available: boolean;
  baseUrl: string;
  models: string[];
  error?: string;
}

const MODE_PROVIDER: Record<SynthesisMode, SynthesisProvider> = {
  local: "ollama",
  "cloud-long": "gemini",
  "cloud-fast": "groq",
};

const GEMINI_LONG_DEFAULT_MODEL = "gemini-3.5-flash-lite";
const GROQ_FAST_DEFAULT_MODEL = "openai/gpt-oss-120b";
const OLLAMA_FALLBACK_MODELS = ["llama3.1", "qwen2.5"];

/** Tamaños de bloque que usa el servidor al dividir (solo para mostrar una estimación). */
const LONG_CHUNK_CHARS = 90_000;
const LOCAL_CHUNK_CHARS = 12_000;

function providerToMode(provider: string): SynthesisMode {
  if (provider === "ollama") return "local";
  if (provider === "gemini") return "cloud-long";
  return "cloud-fast";
}

const MEDIA_ENGINE_META: Record<
  MediaEngine,
  { label: string; description: string }
> = {
  "whisper-small": {
    label: "Whisper Local · small · gratis, offline, sin límites",
    description:
      "Corre en tu equipo con @huggingface/transformers. Sin cuotas, sin límite de tokens ni de tamaño: transcribe la clase completa, de principio a fin, a .md literal. Solo audio (en un .mp4 usa la pista de audio). En CPU puede tardar tanto como la clase o más; la primera vez descarga el modelo.",
  },
  "whisper-base": {
    label: "Whisper Local · base · más rápido, menor precisión",
    description:
      "Misma ejecución local y sin límites, pero con el modelo más liviano: bastante más veloz y menos preciso con vocabulario técnico. Solo audio.",
  },
  groq: {
    label: "Groq · Whisper large-v3-turbo · nube gratuita, solo audio",
    description:
      "Muy rápido. Si el audio pesa más de 24 MB se divide en bloques de hasta 40 min y el texto literal se concatena en orden, sin pasar por ningún LLM. No captura lo escrito en el pizarrón ni las diapositivas.",
  },
  gemini: {
    label: "Gemini 2.5 Flash · .mp4 con pizarrón y diapositivas",
    description:
      "Además del audio transcribe textualmente ecuaciones, gráficos y anotaciones visuales. Procesa el video por tramos de 30 min (00:00-30:00, 30:00-60:00, ...) con 65.536 tokens de salida por tramo y los une en orden.",
  },
};

const SYNTHESIS_MODE_META: Array<{
  mode: SynthesisMode;
  title: string;
  description: string;
}> = [
  {
    mode: "local",
    title: "Modo Local · Sin límite de tokens",
    description:
      "Ollama en tu equipo (llama3.1 / qwen2.5). Procesa el .md completo por secciones, gratis y sin cuotas de nube.",
  },
  {
    mode: "cloud-long",
    title: "Nube Largo · Sin recortes",
    description:
      "Gemini 2.5 Flash con chunking automático: divide el .md extenso en bloques y ensambla la síntesis completa sin perder el desarrollo técnico (P1/P2).",
  },
  {
    mode: "cloud-fast",
    title: "Nube Rápido · Con límite de tokens",
    description:
      "Groq Llama 3.3 70B. Ideal para clases cortas o apuntes medianos donde importa la velocidad máxima.",
  },
];

/**
 * Sube el archivo como cuerpo crudo con XMLHttpRequest (progreso real de subida, sin cargar los GB
 * en memoria) y lee en vivo el stream NDJSON con el estado del procesamiento del servidor.
 */
function uploadMediaWithProgress(
  url: string,
  file: File,
  handlers: {
    onUploadProgress: (percent: number) => void;
    onEvent: (event: MediaStreamEvent) => void;
  }
): Promise<MediaUploadResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let consumed = 0;
    let finalEvent: MediaStreamEvent | null = null;

    const handleLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      try {
        const event = JSON.parse(line) as MediaStreamEvent;
        if (event.type === "done" || event.type === "error") finalEvent = event;
        handlers.onEvent(event);
      } catch {
        // Línea incompleta o ajena al protocolo: se ignora.
      }
    };

    const consumeLines = (flushRemainder: boolean) => {
      const text = xhr.responseText;
      let newline = text.indexOf("\n", consumed);
      while (newline !== -1) {
        handleLine(text.slice(consumed, newline));
        consumed = newline + 1;
        newline = text.indexOf("\n", consumed);
      }
      if (flushRemainder && consumed < text.length) {
        handleLine(text.slice(consumed));
        consumed = text.length;
      }
    };

    xhr.open("POST", url);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        handlers.onUploadProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    xhr.onprogress = () => {
      if (xhr.status === 200) consumeLines(false);
    };
    xhr.onload = () => {
      if (xhr.status === 200) {
        consumeLines(true);
        resolve({ status: 200, finalEvent, errorBody: "" });
      } else {
        resolve({ status: xhr.status, finalEvent: null, errorBody: xhr.responseText });
      }
    };
    xhr.onerror = () =>
      reject(new Error("Error de red durante la subida del archivo."));
    xhr.onabort = () => reject(new Error("La subida del archivo fue cancelada."));
    xhr.send(file);
  });
}

const MATERIAL_BADGE: Record<
  CampusMaterialItem["type"],
  { label: string; color: string }
> = {
  pdf: {
    label: "PDF",
    color: "border-rose-500/30 bg-rose-500/10 text-rose-300",
  },
  assignment: {
    label: "Consigna",
    color: "border-amber-500/30 bg-amber-500/10 text-amber-300",
  },
  notice: {
    label: "Aviso",
    color: "border-sky-500/30 bg-sky-500/10 text-sky-300",
  },
  page_text: {
    label: "Página",
    color: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
  },
  link: {
    label: "Enlace",
    color: "border-zinc-700 bg-zinc-800/70 text-zinc-300",
  },
};

export function ClassWorkspace({
  classId,
  health,
  onClassUpdated,
  onOpenSessionModal,
}: ClassWorkspaceProps) {
  const [detail, setDetail] = useState<ClassDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<ActiveTab>("campus");

  // Campus ingest state
  const [campusUrl, setCampusUrl] = useState("");
  const [followSubpages, setFollowSubpages] = useState(true);
  const [maxPdfs, setMaxPdfs] = useState(6);
  const [ingesting, setIngesting] = useState(false);
  const [ingestFeedback, setIngestFeedback] = useState<{
    type: "success" | "error" | "auth";
    text: string;
  } | null>(null);
  const [expandedMaterialId, setExpandedMaterialId] = useState<number | null>(
    null
  );

  // Manual material state
  const [showManualForm, setShowManualForm] = useState(false);
  const [manualType, setManualType] =
    useState<CampusMaterialItem["type"]>("notice");
  const [manualTitle, setManualTitle] = useState("");
  const [manualUrl, setManualUrl] = useState("");
  const [manualText, setManualText] = useState("");
  const [savingManual, setSavingManual] = useState(false);

  // Raw .md base state (transcripción literal; el nombre rawGeminiMd es el de la base de datos)
  const [rawGeminiMd, setRawGeminiMd] = useState("");
  const [savingRaw, setSavingRaw] = useState(false);
  const [rawSavedHint, setRawSavedHint] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Synthesis state (Fase 3)
  const [synthMode, setSynthMode] = useState<SynthesisMode>("cloud-fast");
  const [model, setModel] = useState(GROQ_FAST_DEFAULT_MODEL);
  const [synthesizing, setSynthesizing] = useState(false);
  const [synthError, setSynthError] = useState<{
    message: string;
    code?: string;
    provider?: string;
  } | null>(null);
  const [ollamaInfo, setOllamaInfo] = useState<OllamaInfo>({
    loading: true,
    available: false,
    baseUrl: "http://localhost:11434",
    models: [],
  });

  // Media processing state
  const mediaInputRef = useRef<HTMLInputElement | null>(null);
  const [mediaEngine, setMediaEngine] = useState<MediaEngine>("whisper-small");
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [mediaProcessing, setMediaProcessing] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [compressMedia, setCompressMedia] = useState(true);
  const [mediaStatusText, setMediaStatusText] = useState<string | null>(null);
  const [mediaStatusPct, setMediaStatusPct] = useState<number | null>(null);
  const [mediaDone, setMediaDone] = useState<{
    characters: number;
    parts: number;
  } | null>(null);


  async function loadDetail(preserveTab = false) {
    setLoading(true);
    try {
      const res = await fetch(`/api/classes/${classId}`);
      if (!res.ok) return;
      const data = (await res.json()) as ClassDetailResponse;
      setDetail(data);
      setRawGeminiMd(data.class.rawGeminiMd ?? "");
      setCampusUrl(
        data.class.campusUrl ||
          data.subject?.campusUrl ||
          health?.env.campusBaseUrl ||
          "https://www.asignaturas.ing.unlp.edu.ar/"
      );
      if (data.class.synthesisProvider) {
        setSynthMode(providerToMode(data.class.synthesisProvider));
      }
      if (data.class.synthesisModel) {
        setModel(data.class.synthesisModel);
      }
      if (!preserveTab) {
        if (data.class.synthesizedMd) {
          setActiveTab("synthesis");
        } else if (data.materials.length > 0 && !data.class.rawGeminiMd) {
          setActiveTab("gemini");
        } else {
          setActiveTab("campus");
        }
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch(`/api/classes/${classId}`);
        if (!res.ok || !active) return;
        const data = (await res.json()) as ClassDetailResponse;
        if (!active) return;
        setDetail(data);
        setRawGeminiMd(data.class.rawGeminiMd ?? "");
        setCampusUrl(
          data.class.campusUrl ||
            data.subject?.campusUrl ||
            health?.env.campusBaseUrl ||
            "https://www.asignaturas.ing.unlp.edu.ar/"
        );
        if (data.class.synthesisProvider) {
          setSynthMode(providerToMode(data.class.synthesisProvider));
        }
        if (data.class.synthesisModel) {
          setModel(data.class.synthesisModel);
        }
        if (data.class.synthesizedMd) {
          setActiveTab("synthesis");
        } else if (data.materials.length > 0 && !data.class.rawGeminiMd) {
          setActiveTab("gemini");
        } else {
          setActiveTab("campus");
        }
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [classId]);

  // Consulta qué modelos hay instalados en Ollama cuando se elige el modo local.
  useEffect(() => {
    if (synthMode !== "local") return;
    let active = true;
    (async () => {
      try {
        const res = await fetch("/api/ollama/models");
        const data = (await res.json()) as {
          available: boolean;
          baseUrl?: string;
          models?: Array<{ id: string }>;
          error?: string;
        };
        if (!active) return;
        const names = (data.models ?? []).map((m) => m.id);
        setOllamaInfo({
          loading: false,
          available: Boolean(data.available),
          baseUrl: data.baseUrl ?? "http://localhost:11434",
          models: names,
          error: data.error,
        });
        if (names.length > 0) {
          setModel((prev) => (names.includes(prev) ? prev : names[0]));
        }
      } catch {
        if (!active) return;
        setOllamaInfo((prev) => ({
          ...prev,
          loading: false,
          available: false,
          error: "No se pudo consultar a Ollama.",
        }));
      }
    })();
    return () => {
      active = false;
    };
  }, [synthMode]);

  function getModelChoices(mode: SynthesisMode): ModelChoice[] {
    if (mode === "local") {
      const names =
        ollamaInfo.models.length > 0 ? ollamaInfo.models : OLLAMA_FALLBACK_MODELS;
      return names.map((id) => ({ id, label: "Ollama local" }));
    }

    const providerId = MODE_PROVIDER[mode] as LlmProviderId;
    const fromHealth: ModelChoice[] = (health?.models ?? [])
      .filter((m) => m.provider === providerId)
      .map((m) => ({ id: m.id, label: m.label }));
    const preferred =
      mode === "cloud-long" ? GEMINI_LONG_DEFAULT_MODEL : GROQ_FAST_DEFAULT_MODEL;
    const preferredLabel =
      mode === "cloud-long" ? "Contexto largo con chunking" : "Respuesta rápida";

    const list = fromHealth.some((m) => m.id === preferred)
      ? fromHealth
      : [{ id: preferred, label: preferredLabel }, ...fromHealth];
    return [
      ...list.filter((m) => m.id === preferred),
      ...list.filter((m) => m.id !== preferred),
    ];
  }

  const modelChoices = getModelChoices(synthMode);
  const modelOptions = modelChoices.some((m) => m.id === model)
    ? modelChoices
    : [{ id: model, label: "Guardado en esta clase" }, ...modelChoices];

  function handleModeChange(nextMode: SynthesisMode) {
    setSynthMode(nextMode);
    const choices = getModelChoices(nextMode);
    setModel(choices[0]?.id ?? "");
  }

  const totalExtractedChars = useMemo(() => {
    const materialChars = (detail?.materials ?? []).reduce(
      (acc, m) => acc + (m.extractedText?.length ?? 0),
      0
    );
    return materialChars + rawGeminiMd.length;
  }, [detail?.materials, rawGeminiMd.length]);

  const estimatedTotalTokens = Math.ceil((totalExtractedChars + 3200) / 4);
  const rawDirty = (detail?.class.rawGeminiMd ?? "") !== rawGeminiMd;

  async function handleIngestCampus(e: React.FormEvent) {
    e.preventDefault();
    if (!campusUrl.trim()) return;
    setIngesting(true);
    setIngestFeedback(null);

    try {
      const res = await fetch("/api/campus/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId,
          url: campusUrl.trim(),
          followSubpages,
          maxPdfs,
          replaceScraped: true,
        }),
      });
      const data = await res.json();

      if (res.status === 401 || data.requiresAuth) {
        setIngestFeedback({
          type: "auth",
          text:
            data.message ||
            "El campus requiere autenticación. Inicia sesión con Playwright y reintenta.",
        });
        return;
      }

      if (!res.ok) {
        setIngestFeedback({
          type: "error",
          text: data.error || "No se pudo ingestar la URL del campus.",
        });
        return;
      }

      setIngestFeedback({
        type: "success",
        text: data.message,
      });
      await loadDetail(true);
      await onClassUpdated();
    } catch (err) {
      setIngestFeedback({
        type: "error",
        text: err instanceof Error ? err.message : "Error de conexión",
      });
    } finally {
      setIngesting(false);
    }
  }

  async function handleAddManualMaterial(e: React.FormEvent) {
    e.preventDefault();
    if (!manualTitle.trim()) return;
    setSavingManual(true);
    try {
      const res = await fetch(`/api/classes/${classId}/materials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: manualType,
          title: manualTitle.trim(),
          sourceUrl: manualUrl.trim() || null,
          extractedText: manualText.trim() || null,
        }),
      });
      if (res.ok) {
        setManualTitle("");
        setManualUrl("");
        setManualText("");
        setShowManualForm(false);
        await loadDetail(true);
        await onClassUpdated();
      }
    } finally {
      setSavingManual(false);
    }
  }

  async function handleDeleteMaterial(materialId: number) {
    const res = await fetch(
      `/api/classes/${classId}/materials?materialId=${materialId}`,
      { method: "DELETE" }
    );
    if (res.ok) {
      await loadDetail(true);
      await onClassUpdated();
    }
  }

  async function saveRawGeminiMd(showMessage = true): Promise<boolean> {
    setSavingRaw(true);
    setRawSavedHint(null);
    try {
      const res = await fetch(`/api/classes/${classId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rawGeminiMd }),
      });
      if (!res.ok) return false;
      if (showMessage) {
        setRawSavedHint(".md base guardado en SQLite.");
      }
      await loadDetail(true);
      await onClassUpdated();
      return true;
    } finally {
      setSavingRaw(false);
    }
  }

  function handleFileUpload(file: File) {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setRawGeminiMd(reader.result);
        setRawSavedHint(
          `Archivo "${file.name}" cargado. Haz clic en Guardar o Sintetizar.`
        );
      }
    };
    reader.readAsText(file, "utf-8");
  }

  async function runSynthesis(
    overrideMode?: SynthesisMode,
    overrideModel?: string
  ) {
    const activeMode = overrideMode ?? synthMode;
    const activeModel = overrideModel ?? model;
    if (overrideMode) setSynthMode(overrideMode);
    if (overrideModel) setModel(overrideModel);

    setSynthesizing(true);
    setSynthError(null);

    try {
      if (rawDirty) {
        const saved = await saveRawGeminiMd(false);
        if (!saved) {
          setSynthError({
            message: "No se pudo guardar el .md base antes de sintetizar.",
          });
          return;
        }
      }

      const res = await fetch("/api/synthesize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          classId,
          mode: activeMode,
          provider: MODE_PROVIDER[activeMode],
          model: activeModel,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        setSynthError({
          message: data.error || "Error durante la síntesis.",
          code: data.code,
          provider: data.provider,
        });
        await loadDetail(true);
        await onClassUpdated();
        return;
      }

      await loadDetail(true);
      await onClassUpdated();
      setActiveTab("synthesis");
    } catch (err) {
      setSynthError({
        message: err instanceof Error ? err.message : "Error de red al sintetizar",
      });
    } finally {
      setSynthesizing(false);
    }
  }

  function selectMediaFile(file: File) {
    const extension = file.name.toLowerCase().split(".").pop();
    if (extension !== "mp3" && extension !== "mp4") {
      setMediaError("Solo se permiten archivos .mp3 y .mp4.");
      return;
    }
    if (file.size > 2 * 1024 * 1024 * 1024) {
      setMediaError("El archivo supera el límite de 2 GB.");
      return;
    }
    setMediaError(null);
    setMediaDone(null);
    setMediaFile(file);
  }

  async function processMediaFile() {
    if (!mediaFile) return;

    if (mediaEngine === "groq" && !health?.env.hasGroqKey) {
      setMediaError("Falta GROQ_API_KEY en el archivo .env para usar Groq Whisper.");
      return;
    }
    if (mediaEngine === "gemini" && !health?.env.hasGeminiKey) {
      setMediaError("Falta GEMINI_API_KEY en el archivo .env para usar Gemini.");
      return;
    }

    if (
      rawGeminiMd.trim() &&
      !window.confirm(
        "Ya hay un .md base para esta clase. Procesar la grabación lo va a reemplazar. ¿Continuar?"
      )
    ) {
      return;
    }

    setMediaProcessing(true);
    setMediaError(null);
    setMediaDone(null);
    setMediaStatusText("Subiendo archivo... 0%");
    setMediaStatusPct(0);

    try {
      const query = new URLSearchParams({
        classId: String(classId),
        engine: mediaEngine,
        fileName: mediaFile.name,
        compress: compressMedia ? "1" : "0",
      });

      const result = await uploadMediaWithProgress(
        `/api/transcribe?${query.toString()}`,
        mediaFile,
        {
          onUploadProgress: (percent) => {
            if (percent < 100) {
              setMediaStatusText(`Subiendo archivo... ${percent}%`);
              setMediaStatusPct(percent);
            } else {
              setMediaStatusText("Archivo recibido. Iniciando procesamiento...");
              setMediaStatusPct(null);
            }
          },
          onEvent: (event) => {
            if (event.type !== "phase") return;
            setMediaStatusText(
              event.percent !== undefined
                ? `${event.message} ${event.percent}%`
                : event.message
            );
            setMediaStatusPct(event.percent ?? null);
          },
        }
      );

      if (result.status !== 200) {
        let message = `No se pudo procesar el archivo multimedia (HTTP ${result.status}).`;
        try {
          const parsed = JSON.parse(result.errorBody) as { error?: string };
          if (parsed.error) message = parsed.error;
        } catch {
          // Cuerpo no JSON: se deja el mensaje genérico.
        }
        setMediaError(message);
        await onClassUpdated();
        return;
      }

      const finalEvent = result.finalEvent;
      if (!finalEvent) {
        setMediaError(
          "Se cortó la conexión antes de terminar. Si el servidor siguió procesando, la transcripción aparecerá al recargar la clase."
        );
        await loadDetail(true);
        await onClassUpdated();
        return;
      }

      if (finalEvent.type === "error") {
        setMediaError(finalEvent.message);
        await onClassUpdated();
        return;
      }

      if (finalEvent.type === "done") {
        setMediaFile(null);
        await loadDetail(true);
        await onClassUpdated();
        setMediaDone({ characters: finalEvent.characters, parts: finalEvent.parts });
        setRawSavedHint(
          "Transcripción literal guardada como .md base en SQLite. No se sintetizó automáticamente."
        );
      }
    } catch (error) {
      setMediaError(
        error instanceof Error
          ? error.message
          : "Error de red durante el procesamiento."
      );
    } finally {
      setMediaProcessing(false);
      setMediaStatusText(null);
      setMediaStatusPct(null);
    }
  }

  function downloadRawMarkdown() {
    if (!rawGeminiMd.trim()) return;
    const blob = new Blob([rawGeminiMd], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${downloadBaseName || `clase-${classId}`}-transcripcion-literal.md`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  if (loading && !detail) {
    return (
      <div className="flex flex-1 items-center justify-center p-12 text-sm text-zinc-400">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        Cargando clase...
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="flex flex-1 items-center justify-center p-12 text-sm text-zinc-400">
        No se pudo cargar la clase seleccionada.
      </div>
    );
  }

  const downloadBaseName = `${detail.subject?.name ?? "materia"}-${detail.class.title}`
    .toLowerCase()
    .replace(/[^a-z0-9áéíóúñ]+/gi, "-")
    .replace(/^-|-$/g, "");

  const hasSynthesisInput =
    rawGeminiMd.trim().length > 0 || detail.materials.length > 0;

  const estimatedChunks = Math.max(
    1,
    Math.ceil(
      rawGeminiMd.length /
        (synthMode === "local" ? LOCAL_CHUNK_CHARS : LONG_CHUNK_CHARS)
    )
  );

  const modeStatus = (mode: SynthesisMode): { text: string; ok: boolean } => {
    if (mode === "local") {
      if (ollamaInfo.loading) return { text: "Buscando Ollama...", ok: true };
      return ollamaInfo.available
        ? { text: "Ollama activo", ok: true }
        : { text: "Ollama no detectado", ok: false };
    }
    if (mode === "cloud-long") {
      return health?.env.hasGeminiKey
        ? { text: "Key lista", ok: true }
        : { text: "Sin API key", ok: false };
    }
    return health?.env.hasGroqKey
      ? { text: "Key lista", ok: true }
      : { text: "Sin API key", ok: false };
  };

  const modeIcon = (mode: SynthesisMode) => {
    if (mode === "local") return <Server className="h-3.5 w-3.5 text-emerald-400" />;
    if (mode === "cloud-long") return <Cpu className="h-3.5 w-3.5 text-sky-400" />;
    return <Zap className="h-3.5 w-3.5 text-amber-400" />;
  };

  const renderSynthesisControls = () => (
    <>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        {SYNTHESIS_MODE_META.map((meta) => {
          const status = modeStatus(meta.mode);
          return (
            <button
              key={meta.mode}
              type="button"
              onClick={() => handleModeChange(meta.mode)}
              className={`rounded-xl border p-4 text-left transition ${
                synthMode === meta.mode
                  ? "border-emerald-500/60 bg-emerald-500/10"
                  : "border-zinc-800 bg-zinc-950/60 hover:border-zinc-700"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-100">
                  {modeIcon(meta.mode)}
                  {meta.title}
                </span>
                <span
                  className={`shrink-0 text-[11px] ${
                    status.ok ? "text-emerald-400" : "text-red-400"
                  }`}
                >
                  {status.text}
                </span>
              </div>
              <p className="mt-1.5 text-xs text-zinc-400">{meta.description}</p>
            </button>
          );
        })}
      </div>

      {/* Model Selector + Run Button */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-1 items-center gap-2">
          <label className="text-xs font-medium text-zinc-400 shrink-0">
            Modelo activo:
          </label>
          <select
            value={model}
            onChange={(e) => setModel(e.target.value)}
            className="w-full max-w-sm rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs font-mono text-zinc-100 focus:border-emerald-500 focus:outline-none"
          >
            {modelOptions.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id} — {m.label}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          disabled={synthesizing || !hasSynthesisInput}
          onClick={() => runSynthesis()}
          className="inline-flex items-center justify-center gap-2 rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
        >
          {synthesizing ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              Sintetizando...
            </>
          ) : (
            <>
              <Sparkles className="h-4 w-4" />
              Sintetizar con Prioridades
            </>
          )}
        </button>
      </div>

      {synthMode === "local" && !ollamaInfo.loading && !ollamaInfo.available ? (
        <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <span>
            No se detectó Ollama en{" "}
            <code className="font-mono">{ollamaInfo.baseUrl}</code>. Inicialo con{" "}
            <code className="font-mono">ollama serve</code> y descargá un modelo con{" "}
            <code className="font-mono">ollama pull llama3.1</code>.
          </span>
        </div>
      ) : null}

      {synthMode === "local" ? (
        <p className="text-xs text-zinc-500">
          Sin cuotas ni límite de tokens de nube. El .md se procesa por secciones
          (~{estimatedChunks} bloque{estimatedChunks === 1 ? "" : "s"}); el tiempo depende de
          tu hardware.
        </p>
      ) : null}

      {synthMode === "cloud-long" ? (
        <p className="text-xs text-zinc-500">
          {rawGeminiMd.length > 150_000
            ? `El .md es extenso: se divide en ~${estimatedChunks} bloques y se ensambla la síntesis completa.`
            : "Si el .md es muy extenso se divide automáticamente en bloques; si no, se procesa en una sola pasada."}
        </p>
      ) : null}

      {synthMode === "cloud-fast" && estimatedTotalTokens > 6500 ? (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
          <span>
            El contexto acumulado (~{estimatedTotalTokens.toLocaleString()}{" "}
            tokens) es extenso. Si Groq devuelve límite TPM/429, usa{" "}
            <strong>Nube Largo (Gemini)</strong> o el <strong>Modo Local</strong>.
          </span>
        </div>
      ) : null}

      {synthError ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-200">
          <div className="space-y-0.5">
            <p className="font-medium">{synthError.message}</p>
          </div>
          {synthError.provider === "groq" &&
          (synthError.code === "RATE_LIMIT" ||
            synthError.code === "PAYLOAD_TOO_LARGE") ? (
            <button
              type="button"
              onClick={() => runSynthesis("cloud-long", GEMINI_LONG_DEFAULT_MODEL)}
              className="rounded-md bg-sky-500 px-3 py-1.5 text-xs font-medium text-zinc-950 hover:bg-sky-400"
            >
              Reintentar con Nube Largo (Gemini 2.5 Flash)
            </button>
          ) : null}
        </div>
      ) : null}
      {!hasSynthesisInput ? (
        <p className="text-xs text-zinc-500">
          Carga o genera el .md base, o ingesta al menos un material del
          campus, para poder sintetizar.
        </p>
      ) : null}
    </>
  );

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Top Header */}
      <header className="border-b border-zinc-800 bg-zinc-950/80 px-6 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-xs text-zinc-400">
              <BookOpen className="h-3.5 w-3.5 text-emerald-400" />
              <span>{detail.subject?.name}</span>
              {detail.subject?.code ? (
                <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">
                  {detail.subject.code}
                </span>
              ) : null}
            </div>
            <h1 className="mt-1 text-xl font-semibold tracking-tight text-zinc-50">
              {detail.class.title}
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-400">
              Contexto estimado:{" "}
              <strong className="font-mono text-zinc-200">
                ~{estimatedTotalTokens.toLocaleString()} tokens
              </strong>
            </span>
            {detail.class.synthesizedAt ? (
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-xs text-emerald-300">
                <CheckCircle2 className="h-3.5 w-3.5" />
                {detail.class.synthesisModel}
              </span>
            ) : null}
          </div>
        </div>

        {/* 3-Step Pipeline Navigation */}
        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setActiveTab("campus")}
            className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-xs font-medium transition ${
              activeTab === "campus"
                ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-200"
                : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
            }`}
          >
            <Globe className="h-3.5 w-3.5" />
            1. Campus ({detail.materials.length})
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("gemini")}
            className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-xs font-medium transition ${
              activeTab === "gemini"
                ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-200"
                : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
            }`}
          >
            <FileText className="h-3.5 w-3.5" />
            2. Transcripción .md
            {rawGeminiMd.trim() ? (
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
            ) : null}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("synthesis")}
            className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-xs font-medium transition ${
              activeTab === "synthesis"
                ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-200"
                : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
            }`}
          >
            <Sparkles className="h-3.5 w-3.5" />
            3. Síntesis y Lectura .md
            {detail.class.synthesizedMd ? (
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
            ) : null}
          </button>
        </div>
      </header>

      {/* Main Content Scroll Area */}
      <div className="flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-5xl space-y-6">
          {/* TAB 1: CAMPUS INGEST */}
          {activeTab === "campus" ? (
            <section className="space-y-5">
              <form
                onSubmit={handleIngestCampus}
                className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-zinc-100">
                      Ingesta Automática desde el Campus (Playwright)
                    </h2>
                    <p className="text-xs text-zinc-400">
                      Extrae texto de la clase, avisos, consignas, subpáginas y
                      descarga PDFs asociados usando tu sesión persistente.
                    </p>
                  </div>
                </div>

                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    type="url"
                    required
                    value={campusUrl}
                    onChange={(e) => setCampusUrl(e.target.value)}
                    placeholder="https://www.asignaturas.ing.unlp.edu.ar/course/view.php?id=..."
                    className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3.5 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={ingesting}
                    className="inline-flex items-center justify-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
                  >
                    {ingesting ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Extrayendo...
                      </>
                    ) : (
                      <>
                        <RefreshCw className="h-4 w-4" />
                        Ingestar URL
                      </>
                    )}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-5 text-xs text-zinc-400">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={followSubpages}
                      onChange={(e) => setFollowSubpages(e.target.checked)}
                      className="rounded border-zinc-700 bg-zinc-950 accent-emerald-500"
                    />
                    Seguir consignas, foros y páginas Moodle enlazadas
                  </label>

                  <label className="inline-flex items-center gap-2">
                    <span>Máx. PDFs:</span>
                    <input
                      type="number"
                      min={0}
                      max={15}
                      value={maxPdfs}
                      onChange={(e) =>
                        setMaxPdfs(Math.max(0, Math.min(15, Number(e.target.value))))
                      }
                      className="w-16 rounded border border-zinc-800 bg-zinc-950 px-2 py-1 text-center font-mono text-zinc-200"
                    />
                  </label>
                </div>

                {ingestFeedback ? (
                  <div
                    className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-xs ${
                      ingestFeedback.type === "success"
                        ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                        : ingestFeedback.type === "auth"
                          ? "border-amber-500/40 bg-amber-500/10 text-amber-200"
                          : "border-red-500/40 bg-red-500/10 text-red-200"
                    }`}
                  >
                    <span>{ingestFeedback.text}</span>
                    {ingestFeedback.type === "auth" ? (
                      <button
                        type="button"
                        onClick={onOpenSessionModal}
                        className="rounded-md bg-amber-500 px-3 py-1.5 text-xs font-medium text-zinc-950 hover:bg-amber-400"
                      >
                        Abrir login Playwright
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </form>

              {/* Materials List */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-zinc-200">
                    Materiales asociados a esta clase ({detail.materials.length})
                  </h3>
                  <button
                    type="button"
                    onClick={() => setShowManualForm((v) => !v)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Agregar material manual
                  </button>
                </div>

                {showManualForm ? (
                  <form
                    onSubmit={handleAddManualMaterial}
                    className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4 space-y-3"
                  >
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <select
                        value={manualType}
                        onChange={(e) =>
                          setManualType(
                            e.target.value as CampusMaterialItem["type"]
                          )
                        }
                        className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-100"
                      >
                        <option value="notice">Aviso</option>
                        <option value="assignment">Consigna / TP</option>
                        <option value="page_text">Texto / Apunte</option>
                        <option value="link">Enlace</option>
                      </select>
                      <input
                        type="text"
                        required
                        value={manualTitle}
                        onChange={(e) => setManualTitle(e.target.value)}
                        placeholder="Título (ej: Consigna TP2)"
                        className="sm:col-span-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-100"
                      />
                    </div>
                    <input
                      type="url"
                      value={manualUrl}
                      onChange={(e) => setManualUrl(e.target.value)}
                      placeholder="URL opcional..."
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-100"
                    />
                    <textarea
                      rows={4}
                      value={manualText}
                      onChange={(e) => setManualText(e.target.value)}
                      placeholder="Pega aquí texto del campus, consignas o anuncios..."
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs text-zinc-100"
                    />
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setShowManualForm(false)}
                        className="rounded-lg px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200"
                      >
                        Cancelar
                      </button>
                      <button
                        type="submit"
                        disabled={savingManual}
                        className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
                      >
                        {savingManual ? "Guardando..." : "Guardar material"}
                      </button>
                    </div>
                  </form>
                ) : null}

                {detail.materials.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-zinc-800 p-8 text-center text-xs text-zinc-500">
                    Todavía no hay materiales del campus para esta clase. Pega una
                    URL arriba para extraer PDFs/avisos o agrega uno manualmente.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {detail.materials.map((m) => {
                      const badge = MATERIAL_BADGE[m.type];
                      const isExpanded = expandedMaterialId === m.id;
                      return (
                        <div
                          key={m.id}
                          className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-3.5"
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span
                                  className={`rounded border px-2 py-0.5 text-[11px] font-medium ${badge.color}`}
                                >
                                  {badge.label}
                                </span>
                                <h4 className="truncate text-sm font-medium text-zinc-100">
                                  {m.title}
                                </h4>
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-zinc-500">
                                {m.extractedText ? (
                                  <span>
                                    {m.extractedText.length.toLocaleString()}{" "}
                                    caracteres extraídos
                                  </span>
                                ) : (
                                  <span>Solo referencia</span>
                                )}
                                {m.localFilePath ? (
                                  <span className="font-mono text-[11px] text-zinc-400">
                                    {m.localFilePath}
                                  </span>
                                ) : null}
                                {m.sourceUrl ? (
                                  <a
                                    href={m.sourceUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1 text-emerald-400 hover:underline"
                                  >
                                    Abrir fuente
                                    <ExternalLink className="h-3 w-3" />
                                  </a>
                                ) : null}
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5">
                              {m.extractedText ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedMaterialId(
                                      isExpanded ? null : m.id
                                    )
                                  }
                                  className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
                                >
                                  {isExpanded ? "Ocultar texto" : "Ver texto"}
                                </button>
                              ) : null}
                              <button
                                type="button"
                                onClick={() => handleDeleteMaterial(m.id)}
                                title="Eliminar material"
                                className="rounded-lg p-1.5 text-zinc-500 hover:bg-red-500/10 hover:text-red-400"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>

                          {isExpanded && m.extractedText ? (
                            <pre className="mt-3 max-h-72 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs leading-5 text-zinc-300 whitespace-pre-wrap">
                              {m.extractedText}
                            </pre>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>
          ) : null}

          {/* TAB 2: TRANSCRIPCIÓN LITERAL (.md base) */}
          {activeTab === "gemini" ? (
            <section className="space-y-4">
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-zinc-100">
                      .md Base de la Clase (Transcripción literal)
                    </h2>
                    <p className="text-xs text-zinc-400">
                      Pega el contenido Markdown o sube un archivo{" "}
                      <code className="font-mono text-zinc-300">.md</code>{" "}
                      generado previamente, o transcribí una grabación más abajo. Este
                      texto es la base de la clase y se mantiene separado de cualquier
                      resumen.
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".md,.markdown,.txt"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) handleFileUpload(file);
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      Subir archivo .md
                    </button>

                    <button
                      type="button"
                      disabled={savingRaw || !rawDirty}
                      onClick={() => saveRawGeminiMd(true)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-500 disabled:opacity-40"
                    >
                      {savingRaw ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Save className="h-3.5 w-3.5" />
                      )}
                      {rawDirty ? "Guardar cambios" : "Guardado"}
                    </button>

                    <button
                      type="button"
                      disabled={!rawGeminiMd.trim()}
                      onClick={downloadRawMarkdown}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/20 disabled:opacity-40"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Descargar .md (Transcripción literal)
                    </button>
                  </div>
                </div>

                <div
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const file = e.dataTransfer.files?.[0];
                    if (file) handleFileUpload(file);
                  }}
                >
                  <textarea
                    value={rawGeminiMd}
                    onChange={(e) => {
                      setRawGeminiMd(e.target.value);
                      setRawSavedHint(null);
                    }}
                    rows={18}
                    placeholder="[00:00] Transcripción literal de la clase...&#10;&#10;Pega o arrastra aquí el archivo .md, o transcribí una grabación más abajo."
                    className="w-full rounded-xl border border-zinc-800 bg-zinc-950 p-4 font-mono text-xs leading-6 text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
                    spellCheck={false}
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500">
                  <span>
                    {rawGeminiMd.length.toLocaleString()} caracteres · ~
                    {Math.ceil(rawGeminiMd.length / 4).toLocaleString()} tokens
                  </span>
                  {rawSavedHint ? (
                    <span className="text-emerald-400">{rawSavedHint}</span>
                  ) : rawDirty ? (
                    <span className="text-amber-400">
                      Cambios sin guardar (se guardarán automáticamente al
                      sintetizar)
                    </span>
                  ) : null}
                </div>
              </div>

              {/* Synthesis directly from the base .md */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-4">
                <div>
                  <h2 className="text-sm font-semibold text-zinc-100">
                    Sintetizar este .md con la Matriz de Prioridades (opcional)
                  </h2>
                  <p className="text-xs text-zinc-400">
                    Cruza el .md base de arriba + {detail.materials.length}{" "}
                    materiales del campus aplicando{" "}
                    <code className="font-mono text-zinc-300">
                      config/priorities.md
                    </code>
                    . El resultado se abre en la pestaña 3 y la transcripción literal
                    queda intacta.
                  </p>
                </div>
                {renderSynthesisControls()}
              </div>

              {/* Media Processing */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-zinc-100">
                    Procesamiento de Grabaciones
                  </h2>
                  <p className="text-xs text-zinc-400">
                    Transcribe grabaciones de clases a un .md literal, palabra por palabra
                    (sin resumir). La síntesis es un paso aparte y manual.
                  </p>
                </div>

                <div
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const file = e.dataTransfer.files?.[0];
                    if (file) selectMediaFile(file);
                  }}
                  className="mt-3 rounded-xl border border-dashed border-zinc-700 bg-zinc-950/70 p-4"
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
                    <div className="space-y-2">
                      <p className="text-xs font-medium text-zinc-200">
                        Transcribir grabación completa a .md literal
                      </p>
                      <p className="text-[11px] text-zinc-500">
                        Arrastra un .mp3/.mp4 o selecciónalo. Transcripción literal y
                        completa con marcas de tiempo [mm:ss]; prohibido resumir,
                        parafrasear u omitir.
                      </p>
                      <input
                        ref={mediaInputRef}
                        type="file"
                        accept=".mp3,.mp4,audio/mpeg,video/mp4"
                        className="hidden"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) selectMediaFile(file);
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => mediaInputRef.current?.click()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
                      >
                        <Upload className="h-3.5 w-3.5" />
                        {mediaFile ? mediaFile.name : "Seleccionar .mp3 o .mp4"}
                      </button>
                    </div>

                    <div className="flex flex-wrap items-end gap-2">
                      <label className="space-y-1 text-xs text-zinc-400">
                        <span>Motor de transcripción</span>
                        <select
                          value={mediaEngine}
                          disabled={mediaProcessing}
                          onChange={(e) => {
                            setMediaEngine(e.target.value as MediaEngine);
                            setMediaError(null);
                          }}
                          className="block rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-100"
                        >
                          {(Object.keys(MEDIA_ENGINE_META) as MediaEngine[]).map(
                            (engine) => (
                              <option key={engine} value={engine}>
                                {MEDIA_ENGINE_META[engine].label}
                              </option>
                            )
                          )}
                        </select>
                      </label>
                      <button
                        type="button"
                        disabled={!mediaFile || mediaProcessing}
                        onClick={processMediaFile}
                        className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-40"
                      >
                        {mediaProcessing ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="h-3.5 w-3.5" />
                        )}
                        {mediaProcessing ? "Procesando grabación..." : "Transcribir y guardar"}
                      </button>
                    </div>
                  </div>

                  <p className="mt-2 text-[11px] text-zinc-500">
                    {MEDIA_ENGINE_META[mediaEngine].description}
                  </p>

                  <label className="mt-3 inline-flex cursor-pointer items-start gap-2 text-xs text-zinc-300">
                    <input
                      type="checkbox"
                      checked={compressMedia}
                      disabled={mediaProcessing}
                      onChange={(e) => setCompressMedia(e.target.checked)}
                      className="mt-0.5 rounded border-zinc-700 bg-zinc-950 accent-emerald-500"
                    />
                    <span>
                      Comprimir multimedia automáticamente antes de procesar (recomendado
                      para clases largas)
                    </span>
                  </label>
                  {compressMedia &&
                  (mediaEngine === "whisper-small" || mediaEngine === "whisper-base") ? (
                    <p className="mt-1.5 text-[11px] text-zinc-500">
                      Whisper Local decodifica el audio original directamente, así que
                      no recomprime (evita una segunda pérdida de calidad).
                    </p>
                  ) : null}

                  {mediaProcessing && mediaStatusText ? (
                    <div className="mt-3 space-y-1.5">
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                        <div
                          className={`h-full rounded-full bg-sky-500 transition-all ${
                            mediaStatusPct === null ? "animate-pulse" : ""
                          }`}
                          style={{ width: `${mediaStatusPct ?? 100}%` }}
                        />
                      </div>
                      <p className="text-[11px] text-zinc-400">
                        {mediaStatusText}{" "}
                        <span className="text-zinc-500">
                          (puede tardar varios minutos; no cierres esta pestaña)
                        </span>
                      </p>
                    </div>
                  ) : null}

                  {mediaError ? (
                    <p className="mt-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                      {mediaError}
                    </p>
                  ) : null}

                  {mediaDone ? (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
                      <span>
                        Transcripción literal lista (
                        {mediaDone.characters.toLocaleString()} caracteres) y guardada como
                        .md base. No se sintetizó nada: decidí si te quedás con la
                        transcripción o avanzás manualmente a la Fase 3.
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={downloadRawMarkdown}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/20"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Descargar .md (Transcripción literal)
                        </button>
                        <button
                          type="button"
                          onClick={() => setActiveTab("synthesis")}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-100 hover:bg-emerald-500/20"
                        >
                          <Sparkles className="h-3.5 w-3.5" />
                          Ir a sintetizar (Fase 3, opcional)
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            </section>
          ) : null}

          {/* TAB 3: MULTI-LLM SYNTHESIS & VIEWER */}
          {activeTab === "synthesis" ? (
            <section className="space-y-5">
              {/* Router Card */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-zinc-100">
                      Síntesis con Matriz de Prioridades (Fase 3, opcional)
                    </h2>
                    <p className="text-xs text-zinc-400">
                      Cruza los {detail.materials.length} materiales del campus +
                      el .md base aplicando{" "}
                      <code className="font-mono text-zinc-300">
                        config/priorities.md
                      </code>
                      . Elegí el modo según la extensión de la clase.
                    </p>
                  </div>
                </div>

                {renderSynthesisControls()}
              </div>

              {/* Synthesized Output Viewer */}
              {detail.class.synthesizedMd ? (
                <MarkdownViewer
                  content={detail.class.synthesizedMd}
                  downloadFileName={downloadBaseName || `clase-${classId}`}
                  subtitle={
                    detail.class.synthesisModel
                      ? `Generado con ${detail.class.synthesisModel}`
                      : undefined
                  }
                />
              ) : (
                <div className="rounded-xl border border-dashed border-zinc-800 p-10 text-center text-xs text-zinc-500">
                  Aún no se generó el documento sintetizado. Selecciona un
                  modo arriba y haz clic en{" "}
                  <strong className="text-zinc-300">
                    Sintetizar con Prioridades
                  </strong>
                  .
                </div>
              )}

              {/* Execution Logs */}
              {detail.logs.length > 0 ? (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
                  <h3 className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                    Historial reciente de síntesis
                  </h3>
                  <div className="space-y-1.5">
                    {detail.logs.slice(0, 5).map((log) => (
                      <div
                        key={log.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/70 bg-zinc-950/60 px-3 py-2 text-xs"
                      >
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 rounded-full ${
                              log.status === "success"
                                ? "bg-emerald-400"
                                : log.status === "rate_limited"
                                  ? "bg-amber-400"
                                  : "bg-red-400"
                            }`}
                          />
                          <span className="font-mono text-zinc-200">
                            {log.provider}/{log.model}
                          </span>
                          {log.errorMessage ? (
                            <span className="text-red-300 truncate max-w-md">
                              — {log.errorMessage}
                            </span>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-3 font-mono text-[11px] text-zinc-500">
                          {log.promptTokens !== null ? (
                            <span>
                              {log.promptTokens}→{log.completionTokens} tok
                            </span>
                          ) : null}
                          {log.durationMs !== null ? (
                            <span>{(log.durationMs / 1000).toFixed(1)}s</span>
                          ) : null}
                          <span>
                            {new Date(log.createdAt).toLocaleTimeString()}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}