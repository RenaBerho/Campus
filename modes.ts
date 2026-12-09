import {
  GoogleGenAI,
  type Content,
  type GenerateContentResponse,
} from "@google/genai";
import { getGeminiApiKey, getGroqApiKey, getOllamaBaseUrl } from "@/lib/env";
import { LlmRouterError, type LlmProviderId } from "@/lib/llm/types";

export type SynthesisMode = "local" | "cloud-long" | "cloud-fast";

export const SYNTHESIS_MODES: readonly SynthesisMode[] = [
  "local",
  "cloud-long",
  "cloud-fast",
];

export const DEFAULT_MODELS: Record<SynthesisMode, string> = {
  local: "llama3.1",
  "cloud-long": "gemini-2.5-flash",
  "cloud-fast": "llama-3.3-70b-versatile",
};

const MODE_PROVIDER: Record<SynthesisMode, string> = {
  local: "ollama",
  "cloud-long": "gemini",
  "cloud-fast": "groq",
};

interface ModeConfig {
  /** Si la transcripción cabe acá, se sintetiza en una sola llamada. */
  singlePassMaxChars: number;
  /** Tamaño objetivo de cada bloque cuando hay que dividir. */
  chunkChars: number;
  /** Tope de material del campus que se adjunta (el resto se recorta). */
  materialsMaxChars: number;
  /** Si los pasos por bloque incluyen el material del campus. */
  materialsInChunkPass: boolean;
  /** Presupuesto de caracteres de "resumen por bloque" que ve el paso final. */
  digestBudgetChars: number;
  maxOutputTokens: number;
}

const MODE_CONFIG: Record<Exclude<SynthesisMode, "cloud-fast">, ModeConfig> = {
  local: {
    singlePassMaxChars: 12_000,
    chunkChars: 12_000,
    materialsMaxChars: 16_000,
    materialsInChunkPass: false,
    digestBudgetChars: 10_000,
    maxOutputTokens: 8_192,
  },
  "cloud-long": {
    singlePassMaxChars: 150_000,
    chunkChars: 90_000,
    materialsMaxChars: 150_000,
    materialsInChunkPass: true,
    digestBudgetChars: 60_000,
    maxOutputTokens: 65_536,
  },
};

const OLLAMA_NUM_CTX = 16_384;
const GROQ_MAX_OUTPUT_TOKENS = 8_192;
const GEMINI_MAX_CONTINUATIONS = 3;

export interface ModeSynthesisInput {
  mode: SynthesisMode;
  model?: string;
  /** Prompt de sistema que ya arma tu ruta (priorities.md + estructura obligatoria del .md final). */
  systemPrompt: string;
  /** Texto de los materiales del campus (puede ser vacío). */
  materialsBlock: string;
  /** El .md literal guardado como base de la clase (puede ser vacío si solo hay materiales). */
  transcript: string;
  onProgress?: (message: string) => void;
}

export interface ModeSynthesisResult {
  text: string;
  provider: string;
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  /** 1 = pasada única; >1 = cantidad de bloques procesados. */
  chunks: number;
}

interface Completion {
  text: string;
  promptTokens: number | null;
  completionTokens: number | null;
}

interface CompletionArgs {
  mode: SynthesisMode;
  model: string;
  system: string;
  user: string;
  maxOutputTokens: number;
}

// ───────────────────────────── Errores ─────────────────────────────

function providerError(
  mode: SynthesisMode,
  status: number,
  userMessage: string,
  code: "PROVIDER_ERROR" | "RATE_LIMIT" | "PAYLOAD_TOO_LARGE" = "PROVIDER_ERROR"
): LlmRouterError {
  return new LlmRouterError({
    code,
    // "ollama" no está en LlmProviderId todavía: el cast evita tocar types.ts.
    provider: MODE_PROVIDER[mode] as unknown as LlmProviderId,
    status,
    userMessage,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ───────────────────────────── Ollama ─────────────────────────────

export interface OllamaModelInfo {
  id: string;
  size?: number;
}

export async function listOllamaModels(): Promise<{
  available: boolean;
  baseUrl: string;
  models: OllamaModelInfo[];
  error?: string;
}> {
  const baseUrl = getOllamaBaseUrl();
  try {
    const response = await fetch(`${baseUrl}/api/tags`, {
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) {
      return {
        available: false,
        baseUrl,
        models: [],
        error: `Ollama respondió HTTP ${response.status}.`,
      };
    }
    const data = (await response.json()) as {
      models?: Array<{ name: string; size?: number }>;
    };
    return {
      available: true,
      baseUrl,
      models: (data.models ?? []).map((m) => ({ id: m.name, size: m.size })),
    };
  } catch {
    return {
      available: false,
      baseUrl,
      models: [],
      error: `No se pudo conectar con Ollama en ${baseUrl}.`,
    };
  }
}

async function callOllama(args: CompletionArgs): Promise<Completion> {
  const baseUrl = getOllamaBaseUrl();
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: args.model,
        stream: true,
        messages: [
          { role: "system", content: args.system },
          { role: "user", content: args.user },
        ],
        options: {
          temperature: 0.2,
          num_ctx: OLLAMA_NUM_CTX,
          // -1 = sin tope de salida (hasta que el modelo termine o se llene el contexto).
          num_predict: -1,
        },
      }),
    });
  } catch {
    throw providerError(
      args.mode,
      503,
      `No se pudo conectar con Ollama en ${baseUrl}. Iniciá "ollama serve" y verificá que el modelo esté descargado (ollama pull ${args.model}).`
    );
  }

  if (!response.ok || !response.body) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw providerError(
      args.mode,
      response.status || 502,
      `Ollama devolvió HTTP ${response.status}. ${detail}`.trim()
    );
  }

  // Se lee en streaming: una respuesta larga en CPU puede superar el timeout de headers de fetch.
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let promptTokens: number | null = null;
  let completionTokens: number | null = null;

  const consumeLine = (raw: string) => {
    const line = raw.trim();
    if (!line) return;
    try {
      const event = JSON.parse(line) as {
        message?: { content?: string };
        prompt_eval_count?: number;
        eval_count?: number;
        error?: string;
      };
      if (event.error) {
        throw providerError(args.mode, 502, `Ollama: ${event.error}`);
      }
      if (event.message?.content) text += event.message.content;
      if (typeof event.prompt_eval_count === "number") {
        promptTokens = event.prompt_eval_count;
      }
      if (typeof event.eval_count === "number") {
        completionTokens = event.eval_count;
      }
    } catch (error) {
      if (error instanceof LlmRouterError) throw error;
      // Línea parcial o ajena: se ignora.
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      consumeLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  consumeLine(buffer);

  if (!text.trim()) {
    throw providerError(args.mode, 502, "Ollama devolvió una respuesta vacía.");
  }
  return { text, promptTokens, completionTokens };
}

// ───────────────────────────── Gemini ─────────────────────────────

function statusOf(error: unknown): number | undefined {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    return typeof status === "number" ? status : undefined;
  }
  return undefined;
}

async function callGemini(args: CompletionArgs): Promise<Completion> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw providerError(args.mode, 400, "Falta GEMINI_API_KEY en el archivo .env.");
  }
  const ai = new GoogleGenAI({ apiKey });

  let contents: Content[] = [{ role: "user", parts: [{ text: args.user }] }];
  let accumulated = "";
  let promptTokens = 0;
  let completionTokens = 0;

  for (let round = 0; round <= GEMINI_MAX_CONTINUATIONS; round++) {
    let response: GenerateContentResponse | undefined;
    for (let attempt = 1; ; attempt++) {
      try {
        response = await ai.models.generateContent({
          model: args.model,
          contents,
          config: {
            systemInstruction: args.system,
            temperature: 0.2,
            maxOutputTokens: args.maxOutputTokens,
          },
        });
        break;
      } catch (error) {
        const status = statusOf(error);
        const retriable = status === 429 || status === 503 || status === 500;
        if (!retriable || attempt >= 4) {
          if (status === 429) {
            throw providerError(
              args.mode,
              429,
              "Gemini alcanzó su límite de cuota. Esperá un minuto y reintentá.",
              "RATE_LIMIT"
            );
          }
          throw providerError(
            args.mode,
            status ?? 502,
            `Gemini falló: ${error instanceof Error ? error.message : "error desconocido"}`
          );
        }
        await sleep(attempt * 15_000);
      }
    }

    if (!response) {
      throw providerError(args.mode, 502, "Gemini no devolvió respuesta.");
    }
    const piece = response.text ?? "";
    promptTokens += response.usageMetadata?.promptTokenCount ?? 0;
    completionTokens += response.usageMetadata?.candidatesTokenCount ?? 0;
    const finishReason = String(response.candidates?.[0]?.finishReason ?? "");

    accumulated += (accumulated ? "\n" : "") + piece.trim();
    if (finishReason !== "MAX_TOKENS") break;

    // Si se cortó por tokens se continúa, para no entregar una síntesis truncada.
    contents = [
      { role: "user", parts: [{ text: args.user }] },
      { role: "model", parts: [{ text: accumulated }] },
      {
        role: "user",
        parts: [
          {
            text: "Continuá exactamente desde donde se cortó, sin repetir nada de lo anterior.",
          },
        ],
      },
    ];
  }

  if (!accumulated.trim()) {
    throw providerError(args.mode, 502, "Gemini devolvió una respuesta vacía.");
  }
  return {
    text: accumulated,
    promptTokens: promptTokens || null,
    completionTokens: completionTokens || null,
  };
}

// ───────────────────────────── Groq ─────────────────────────────

async function callGroq(args: CompletionArgs): Promise<Completion> {
  const apiKey = getGroqApiKey();
  if (!apiKey) {
    throw providerError(args.mode, 400, "Falta GROQ_API_KEY en el archivo .env.");
  }

  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: args.model,
      temperature: 0.2,
      max_tokens: Math.min(args.maxOutputTokens, GROQ_MAX_OUTPUT_TOKENS),
      messages: [
        { role: "system", content: args.system },
        { role: "user", content: args.user },
      ],
    }),
  });

  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    if (response.status === 429) {
      throw providerError(
        args.mode,
        429,
        "Groq alcanzó su límite de tokens por minuto. Probá con Nube Largo (Gemini) o el modo Local.",
        "RATE_LIMIT"
      );
    }
    if (response.status === 413) {
      throw providerError(
        args.mode,
        413,
        "El contexto es demasiado grande para Groq. Probá con Nube Largo (Gemini) o el modo Local.",
        "PAYLOAD_TOO_LARGE"
      );
    }
    throw providerError(
      args.mode,
      response.status,
      `Groq devolvió HTTP ${response.status}. ${detail}`.trim()
    );
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const text = data.choices?.[0]?.message?.content ?? "";
  if (!text.trim()) {
    throw providerError(args.mode, 502, "Groq devolvió una respuesta vacía.");
  }
  return {
    text,
    promptTokens: data.usage?.prompt_tokens ?? null,
    completionTokens: data.usage?.completion_tokens ?? null,
  };
}

function complete(args: CompletionArgs): Promise<Completion> {
  if (args.mode === "local") return callOllama(args);
  if (args.mode === "cloud-long") return callGemini(args);
  return callGroq(args);
}

// ───────────────────────────── Utilidades de texto ─────────────────────────────

function clip(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n\n[... material recortado por límite de contexto ...]`;
}

/** Divide la transcripción en bloques de ~maxChars cortando siempre entre líneas con marca de tiempo. */
export function splitTranscript(transcript: string, maxChars: number): string[] {
  const lines = transcript.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let size = 0;

  const flush = () => {
    const joined = current.join("\n").trim();
    if (joined) blocks.push(joined);
    current = [];
    size = 0;
  };

  for (const line of lines) {
    // Una línea gigante sin saltos se parte a la fuerza para no superar el contexto.
    const pieces =
      line.length > maxChars
        ? line.match(new RegExp(`[\\s\\S]{1,${maxChars}}`, "g")) ?? [line]
        : [line];
    for (const piece of pieces) {
      if (size + piece.length + 1 > maxChars && size > 0) flush();
      current.push(piece);
      size += piece.length + 1;
    }
  }
  flush();
  return blocks;
}

function timeRange(block: string): string {
  const stamps = [...block.matchAll(/\[(\d{1,3}:\d{2}(?::\d{2})?)\]/g)].map(
    (m) => m[1]
  );
  if (stamps.length === 0) return "sin marcas de tiempo";
  return `${stamps[0]} a ${stamps[stamps.length - 1]}`;
}

function buildUserPrompt(materials: string, transcript: string, heading: string) {
  const parts: string[] = [];
  if (materials.trim()) {
    parts.push(`## Material oficial del campus\n\n${materials.trim()}`);
  }
  if (transcript.trim()) {
    parts.push(`## ${heading}\n\n${transcript.trim()}`);
  }
  return parts.join("\n\n---\n\n");
}

const DEV_MARK = "<<<DESARROLLO>>>";
const ALERTS_MARK = "<<<ALERTAS_P0>>>";
const SLOT_MARK = "<<<DESARROLLO_AQUI>>>";

function chunkSystemPrompt(base: string, index: number, total: number, range: string) {
  return `${base}

---
MODO DE PROCESAMIENTO POR TRAMOS — tramo ${index} de ${total} (marcas ${range}).
Estás procesando SOLO una parte de la transcripción literal de la clase. Aplicá la Matriz de Prioridades a este tramo conservando TODO el desarrollo técnico P1/P2: definiciones, fórmulas, pasos, ejemplos, ejercicios y errores comunes. Solo el contenido P3 se comprime. No inventes datos que no estén en el tramo ni en el material del campus.
Devolvé EXACTAMENTE dos bloques con estos delimitadores y nada más:
${DEV_MARK}
(secciones en Markdown con encabezados "###" por tema, en español, cada una con la marca [mm:ss] donde empieza el tema)
${ALERTS_MARK}
(viñetas con consignas, fechas, "entra en el examen", etc. detectadas en este tramo; si no hay, escribí "Sin alertas en este tramo.")`;
}

function finalSystemPrompt(base: string) {
  return `${base}

---
MODO DE ENSAMBLADO FINAL. La clase ya fue procesada por tramos y recibís: el material del campus, las alertas P0 de todos los tramos y un extracto de cada tramo.
Escribí el documento final siguiendo la estructura obligatoria, pero SIN redactar el "Desarrollo Estructurado (P1 + P2)": en su lugar escribí en una línea propia exactamente ${SLOT_MARK} y yo inserto ahí el desarrollo completo.
Redactá solamente: 1) Encabezado y metadatos, 2) Resumen ejecutivo, 3) Alertas P0 consolidadas y sin duplicados, ${SLOT_MARK}, luego 5) Brechas / material oficial no cubierto y 6) Checklist de estudio y preguntas de autoevaluación.`;
}

function parseChunkOutput(raw: string): { development: string; alerts: string } {
  const alertsIndex = raw.indexOf(ALERTS_MARK);
  const head = alertsIndex === -1 ? raw : raw.slice(0, alertsIndex);
  const alerts = alertsIndex === -1 ? "" : raw.slice(alertsIndex + ALERTS_MARK.length);
  return {
    development: head.replace(DEV_MARK, "").trim(),
    alerts: alerts.trim(),
  };
}

function assembleFinal(finalText: string, developments: string[]): string {
  const body = `## 4. Desarrollo Estructurado (P1 + P2)\n\n${developments.join("\n\n")}`;
  if (finalText.includes(SLOT_MARK)) {
    return finalText.replace(SLOT_MARK, body);
  }
  // El modelo omitió el marcador: se inserta antes de "Brechas" o, si no existe, al final.
  const gaps = /^#{1,3}\s*(?:5\.|.*Brechas)/im.exec(finalText);
  if (gaps) {
    return `${finalText.slice(0, gaps.index)}${body}\n\n${finalText.slice(gaps.index)}`;
  }
  return `${finalText.trim()}\n\n${body}`;
}

// ───────────────────────────── Orquestación ─────────────────────────────

export async function synthesizeWithMode(
  input: ModeSynthesisInput
): Promise<ModeSynthesisResult> {
  const { mode } = input;
  const model = input.model?.trim() || DEFAULT_MODELS[mode];
  const provider = MODE_PROVIDER[mode];
  const transcript = input.transcript.trim();
  const progress = input.onProgress ?? (() => undefined);

  // Nube Rápido: una sola llamada, con el límite de tokens del proveedor.
  if (mode === "cloud-fast") {
    const done = await complete({
      mode,
      model,
      system: input.systemPrompt,
      user: buildUserPrompt(input.materialsBlock, transcript, "Transcripción literal de la clase"),
      maxOutputTokens: GROQ_MAX_OUTPUT_TOKENS,
    });
    return { ...done, provider, model, chunks: 1 };
  }

  const config = MODE_CONFIG[mode];
  const materials = clip(input.materialsBlock, config.materialsMaxChars);

  // Cabe en una pasada: se usa el prompt de estructura completa tal cual.
  if (transcript.length <= config.singlePassMaxChars) {
    progress("Sintetizando en una sola pasada...");
    const done = await complete({
      mode,
      model,
      system: input.systemPrompt,
      user: buildUserPrompt(materials, transcript, "Transcripción literal de la clase"),
      maxOutputTokens: config.maxOutputTokens,
    });
    return { ...done, provider, model, chunks: 1 };
  }

  // Transcripción larga: map-reduce por bloques, sin recortar el desarrollo técnico.
  const blocks = splitTranscript(transcript, config.chunkChars);
  const developments: string[] = [];
  const alerts: string[] = [];
  let promptTokens = 0;
  let completionTokens = 0;

  for (let index = 0; index < blocks.length; index++) {
    progress(`Procesando bloque ${index + 1} de ${blocks.length}...`);
    const range = timeRange(blocks[index]);
    const done = await complete({
      mode,
      model,
      system: chunkSystemPrompt(input.systemPrompt, index + 1, blocks.length, range),
      user: buildUserPrompt(
        config.materialsInChunkPass ? materials : "",
        blocks[index],
        `Transcripción literal (tramo ${index + 1} de ${blocks.length})`
      ),
      maxOutputTokens: config.maxOutputTokens,
    });
    promptTokens += done.promptTokens ?? 0;
    completionTokens += done.completionTokens ?? 0;

    const parsed = parseChunkOutput(done.text);
    developments.push(parsed.development || done.text.trim());
    if (parsed.alerts && !/^sin alertas/i.test(parsed.alerts)) {
      alerts.push(`**Tramo ${index + 1} (${range})**\n${parsed.alerts}`);
    }
  }

  progress("Ensamblando documento final...");
  const digestPerBlock = Math.max(
    400,
    Math.floor(config.digestBudgetChars / blocks.length)
  );
  const digest = developments
    .map((dev, i) => `### Tramo ${i + 1}\n${clip(dev, digestPerBlock)}`)
    .join("\n\n");

  const finalUser = [
    materials ? `## Material oficial del campus\n\n${materials}` : "",
    `## Alertas P0 detectadas por tramo\n\n${alerts.length > 0 ? alerts.join("\n\n") : "Ninguna."}`,
    `## Extracto del desarrollo de cada tramo\n\n${digest}`,
  ]
    .filter(Boolean)
    .join("\n\n---\n\n");

  const final = await complete({
    mode,
    model,
    system: finalSystemPrompt(input.systemPrompt),
    user: finalUser,
    maxOutputTokens: config.maxOutputTokens,
  });
  promptTokens += final.promptTokens ?? 0;
  completionTokens += final.completionTokens ?? 0;

  return {
    text: assembleFinal(final.text, developments),
    provider,
    model,
    promptTokens: promptTokens || null,
    completionTokens: completionTokens || null,
    chunks: blocks.length,
  };
}