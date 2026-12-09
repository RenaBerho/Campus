import { getGeminiApiKey } from "@/lib/env";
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

const GEMINI_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta/models";
const MAX_RETRIES = 2;
const MAX_AUTO_WAIT_SECONDS = 12;
const MAX_CAP_DOWNGRADES = 4;

interface GeminiApiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string; thought?: boolean }>;
    };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
}

export async function callGeminiGenerateContent(
  input: LlmCompletionInput
): Promise<LlmCompletionResult> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new LlmRouterError({
      code: "MISSING_API_KEY",
      provider: "gemini",
      status: 400,
      userMessage:
        "Falta configurar GEMINI_API_KEY en el archivo .env para usar Google AI Studio.",
    });
  }

  let activeModel = input.model;
  let outputCap = input.maxOutputTokens ?? 8192;
  let capDowngrades = 0;
  const startedAt = Date.now();

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const endpoint = `${GEMINI_BASE_URL}/${encodeURIComponent(activeModel)}:generateContent`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: input.systemPrompt }],
        },
        contents: [
          {
            role: "user",
            parts: [{ text: input.userPrompt }],
          },
        ],
        generationConfig: {
          temperature: input.temperature ?? 0.2,
          maxOutputTokens: outputCap,
        },
      }),
    });

    const rawText = await response.text();
    let payload: GeminiApiResponse = {};
    try {
      payload = rawText ? (JSON.parse(rawText) as GeminiApiResponse) : {};
    } catch {
      payload = {};
    }

    if (response.ok) {
      const textParts =
        payload.candidates?.[0]?.content?.parts
          ?.filter((p) => !p.thought)
          .map((p) => p.text ?? "")
          .filter(Boolean) ?? [];
      const content = textParts.join("\n").trim();

      if (!content) {
        const finishReason = payload.candidates?.[0]?.finishReason ?? "UNKNOWN";
        throw new LlmRouterError({
          code: "EMPTY_RESPONSE",
          provider: "gemini",
          status: 502,
          userMessage: `Gemini (${activeModel}) devolvió una respuesta vacía (motivo: ${finishReason}).`,
        });
      }

      return {
        provider: "gemini",
        model: activeModel,
        content,
        promptTokens: payload.usageMetadata?.promptTokenCount ?? null,
        completionTokens: payload.usageMetadata?.candidatesTokenCount ?? null,
        durationMs: Date.now() - startedAt,
      };
    }

    const errMsg = payload.error?.message ?? `HTTP ${response.status}`;

    if (
      response.status === 404 &&
      activeModel === "gemini-2.5-flash" &&
      errMsg.toLowerCase().includes("no longer available")
    ) {
      activeModel = "gemini-3.5-flash-lite";
      continue;
    }

    if (
      response.status === 400 &&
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

    if (response.status === 401 || response.status === 403) {
      throw new LlmRouterError({
        code: "AUTH_ERROR",
        provider: "gemini",
        status: response.status,
        message: errMsg,
        userMessage:
          "GEMINI_API_KEY inválida o sin permisos en Google AI Studio. Verifica tu clave en .env.",
      });
    }

    if (response.status === 429) {
      const retryAfter = parseRetryAfterSeconds(response.headers);
      const waitSeconds = retryAfter ?? 3 * (attempt + 1);

      if (attempt < MAX_RETRIES && waitSeconds <= MAX_AUTO_WAIT_SECONDS) {
        await sleep(waitSeconds * 1000);
        continue;
      }

      throw new LlmRouterError({
        code: "RATE_LIMIT",
        provider: "gemini",
        status: 429,
        retryAfterSeconds: retryAfter,
        message: errMsg,
        userMessage: retryAfter
          ? `Límite de cuota (429) en Google AI Studio (${activeModel}). Reintenta en ~${retryAfter}s.`
          : `Límite de cuota (429) alcanzado en Google AI Studio (${activeModel}). Espera unos segundos o prueba Groq.`,
      });
    }

    if (response.status >= 500 && attempt < MAX_RETRIES) {
      await sleep(1500 * (attempt + 1));
      continue;
    }

    throw new LlmRouterError({
      code: "PROVIDER_ERROR",
      provider: "gemini",
      status: response.status,
      message: errMsg,
      userMessage: `Error en Google AI Studio (${activeModel}): ${errMsg}`,
    });
  }

  throw new LlmRouterError({
    code: "PROVIDER_ERROR",
    provider: "gemini",
    status: 500,
    userMessage: `No se pudo completar la solicitud en Gemini (${activeModel}).`,
  });
}
