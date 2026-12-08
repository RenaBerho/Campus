import { callGeminiGenerateContent } from "./gemini";
import { callGroqChat } from "./groq";
import {
  getDefaultModelForProvider,
  isValidModelForProvider,
  type LlmCompletionInput,
  type LlmCompletionResult,
  type LlmProviderId,
  LlmRouterError,
} from "./types";

export async function generateWithRouter(params: {
  provider: LlmProviderId;
  model?: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxOutputTokens?: number;
}): Promise<LlmCompletionResult> {
  const model = params.model?.trim() || getDefaultModelForProvider(params.provider);

  if (!isValidModelForProvider(params.provider, model)) {
    throw new LlmRouterError({
      code: "PROVIDER_ERROR",
      provider: params.provider,
      status: 400,
      userMessage: `El modelo "${model}" no está habilitado para el proveedor "${params.provider}".`,
    });
  }

  const input: LlmCompletionInput = {
    provider: params.provider,
    model,
    systemPrompt: params.systemPrompt,
    userPrompt: params.userPrompt,
    temperature: params.temperature,
    maxOutputTokens: params.maxOutputTokens,
  };

  if (params.provider === "groq") {
    return callGroqChat(input);
  }

  return callGeminiGenerateContent(input);
}
