export interface EnvStatus {
  hasGroqKey: boolean;
  hasGeminiKey: boolean;
  campusBaseUrl: string;
}

export function getGroqApiKey(): string | undefined {
  const val = process.env.GROQ_API_KEY?.trim();
  return val && val.length > 0 ? val : undefined;
}

export function getGeminiApiKey(): string | undefined {
  const val = process.env.GEMINI_API_KEY?.trim();
  return val && val.length > 0 ? val : undefined;
}

export function getCampusBaseUrl(): string {
  return process.env.CAMPUS_BASE_URL?.trim() ?? "";
}

export function getEnvStatus(): EnvStatus {
  return {
    hasGroqKey: Boolean(getGroqApiKey()),
    hasGeminiKey: Boolean(getGeminiApiKey()),
    campusBaseUrl: getCampusBaseUrl(),
  };
}
