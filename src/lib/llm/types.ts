export type LlmProviderId = "groq" | "gemini";

export interface LlmModelOption {
  provider: LlmProviderId;
  id: string;
  label: string;
  description: string;
  recommendedFor: string;
}

export const LLM_MODELS: readonly LlmModelOption[] = [
  {
    provider: "groq",
    id: "openai/gpt-oss-120b",
    label: "GPT-OSS 120B (Groq Free)",
    description: "Alta velocidad y razonamiento sólido para clases estándar.",
    recommendedFor: "Resúmenes y materiales de tamaño moderado",
  },
  {
    provider: "groq",
    id: "qwen/qwen3.8-27b",
    label: "Qwen 3.8 27B (Groq Free)",
    description: "Alternativa rápida y precisa en Groq Free Tier.",
    recommendedFor: "Síntesis rápidas o fallback dentro de Groq",
  },
  {
    provider: "gemini",
    id: "gemini-3.5-flash",
    label: "Gemini 3.5 Flash (AI Studio Free)",
    description: "Contexto largo ideal para clases con múltiples PDFs y textos extensos.",
    recommendedFor: "Clases con PDFs extensos o mucha documentación",
  },
  {
    provider: "gemini",
    id: "gemini-3.5-flash-lite",
    label: "Gemini 3.5 Flash Lite (AI Studio Free)",
    description: "Modelo ligero y de alta cuota en Google AI Studio para cuentas nuevas.",
    recommendedFor: "Contexto largo con máxima disponibilidad gratuita",
  },
] as const;

export function getDefaultModelForProvider(provider: LlmProviderId): string {
  return provider === "groq" ? "openai/gpt-oss-120b" : "gemini-3.5-flash";
}

export function isValidModelForProvider(
  provider: LlmProviderId,
  model: string
): boolean {
  if (provider === "gemini" && model === "gemini-2.5-flash") {
    return true;
  }
  return LLM_MODELS.some((m) => m.provider === provider && m.id === model);
}

export interface LlmCompletionInput {
  provider: LlmProviderId;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface LlmCompletionResult {
  provider: LlmProviderId;
  model: string;
  content: string;
  promptTokens: number | null;
  completionTokens: number | null;
  durationMs: number;
}

export type LlmErrorCode =
  | "MISSING_API_KEY"
  | "RATE_LIMIT"
  | "PAYLOAD_TOO_LARGE"
  | "AUTH_ERROR"
  | "PROVIDER_ERROR"
  | "EMPTY_RESPONSE";

export class LlmRouterError extends Error {
  readonly code: LlmErrorCode;
  readonly provider: LlmProviderId;
  readonly status: number;
  readonly retryAfterSeconds: number | null;
  readonly userMessage: string;

  constructor(params: {
    code: LlmErrorCode;
    provider: LlmProviderId;
    status: number;
    userMessage: string;
    message?: string;
    retryAfterSeconds?: number | null;
  }) {
    super(params.message ?? params.userMessage);
    this.name = "LlmRouterError";
    this.code = params.code;
    this.provider = params.provider;
    this.status = params.status;
    this.retryAfterSeconds = params.retryAfterSeconds ?? null;
    this.userMessage = params.userMessage;
  }
}

export function estimateTokenCount(text: string): number {
  return Math.ceil(text.length / 4);
}
