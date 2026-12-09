import { getGroqApiKey } from "@/lib/env";
import { parseRetryAfterSeconds, sleep } from "./retry";
import {
  isOutputCapError,
  MAX_OUTPUT_TOKENS_REQUEST,
  nextOutputCap,
} from "./token-limits";
import {
  type LlmCompletionInput,
  type LlmCompletionResult,
  LlmRouterError,
} from "./types";

const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";
const MAX_RETRIES = 2;
const MAX_AUTO_WAIT_SECONDS = 12;
const MAX_CAP_DOWNGRADES = 4;

interface GroqApiResponse {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
}

function isGroqPayloadTooLargeMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("request too large") ||
    lower.includes("reduce your message") ||
    lower.includes("context length") ||
    lower.includes("context_length_exceeded")
  );
}

export async function callGroqChat(
  input: LlmCompletionInput
): Promise<LlmCompletionResult> {
  const apiKey = getGroqApiKey();
  if (!apiKey) {
    throw new LlmRouterError({
      code: "MISSING_API_KEY",
      provider: "groq",
      status: 400,
      userMessage:
        "Falta configurar GROQ_API_KEY en el archivo .env para usar Groq.",
    });
  }

  const startedAt = Date.now();
  let outputCap = input.maxOutputTokens ?? 4096;
  let capDowngrades = 0;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const response = await fetch(GROQ_CHAT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: input.model,
        messages: [
          { role: "system", content: input.systemPrompt },
          { role: "user", content: input.userPrompt },
        ],
        temperature: input.temperature ?? 0.2,
        max_completion_tokens: outputCap,
      }),
    });

    const rawText = await response.text();
    let payload: GroqApiResponse = {};
    try {
      payload = rawText ? (JSON.parse(rawText) as GroqApiResponse) : {};
    } catch {
      payload = {};
    }

    if (response.ok) {
      const content = payload.choices?.[0]?.message?.content?.trim();
      if (!content) {
        throw new LlmRouterError({
          code: "EMPTY_RESPONSE",
          provider: "groq",
          status: 502,
          userMessage: `Groq (${input.model}) devolvió una respuesta vacía.`,
        });
      }

      return {
        provider: "groq",
        model: input.model,
        content,
        promptTokens: payload.usage?.prompt_tokens ?? null,
        completionTokens: payload.usage?.completion_tokens ?? null,
        durationMs: Date.now() - startedAt,
      };
    }

    const errMsg = payload.error?.message ?? `HTTP ${response.status}`;

    if (response.status === 401 || response.status === 403) {
      throw new LlmRouterError({
        code: "AUTH_ERROR",
        provider: "groq",
        status: response.status,
        message: errMsg,
        userMessage:
          "GROQ_API_KEY inválida o sin permisos. Verifica tu clave en .env.",
      });
    }

    if (
      response.status === 400 &&
      outputCap > 0 &&
      outputCap <= MAX_OUTPUT_TOKENS_REQUEST &&
      isOutputCapError(errMsg) &&
      capDowngrades < MAX_CAP_DOWNGRADES
    ) {
      const lowered = nextOutputCap(outputCap, errMsg);
      if (lowered) {
        outputCap = lowered;
        capDowngrades++;
        attempt--;
        continue;
      }
    }

    if (response.status === 413 || isGroqPayloadTooLargeMessage(errMsg)) {
      throw new LlmRouterError({
        code: "PAYLOAD_TOO_LARGE",
        provider: "groq",
        status: 413,
        message: errMsg,
        userMessage: `El contenido supera el límite de tokens por minuto/contexto del plan gratuito de Groq para ${input.model}. Cambia a Opción B (Gemini 2.5 Flash) para procesar documentos extensos.`,
      });
    }

    if (response.status === 429) {
      const retryAfter = parseRetryAfterSeconds(response.headers);
      const waitSeconds = retryAfter ?? 2 * (attempt + 1);

      if (attempt < MAX_RETRIES && waitSeconds <= MAX_AUTO_WAIT_SECONDS) {
        await sleep(waitSeconds * 1000);
        continue;
      }

      throw new LlmRouterError({
        code: "RATE_LIMIT",
        provider: "groq",
        status: 429,
        retryAfterSeconds: retryAfter,
        message: errMsg,
        userMessage: retryAfter
          ? `Límite de tasa (429) en Groq (${input.model}). Reintenta en ~${retryAfter}s o cambia a Gemini 2.5 Flash.`
          : `Límite de tasa (429) alcanzado en Groq (${input.model}). Espera unos segundos o cambia a Gemini 2.5 Flash.`,
      });
    }

    if (response.status >= 500 && attempt < MAX_RETRIES) {
      await sleep(1500 * (attempt + 1));
      continue;
    }

    throw new LlmRouterError({
      code: "PROVIDER_ERROR",
      provider: "groq",
      status: response.status,
      message: errMsg,
      userMessage: `Error en Groq (${input.model}): ${errMsg}`,
    });
  }

  throw new LlmRouterError({
    code: "PROVIDER_ERROR",
    provider: "groq",
    status: 500,
    userMessage: `No se pudo completar la solicitud en Groq (${input.model}).`,
  });
}
