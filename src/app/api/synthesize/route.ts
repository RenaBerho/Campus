import { z } from "zod";
import { jsonError, jsonOk } from "@/lib/http";
import { LlmRouterError } from "@/lib/llm/types";
import {
  runClassSynthesis,
  SynthesisValidationError,
} from "@/lib/synthesis/engine";

const synthesizeRequestSchema = z.object({
  classId: z.number().int().positive("classId debe ser un entero positivo."),
  provider: z.enum(["groq", "gemini"]),
  model: z.string().trim().optional(),
});

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const parsed = synthesizeRequestSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(parsed.error.issues[0]?.message ?? "Datos inválidos", 400);
    }

    const result = await runClassSynthesis({
      classId: parsed.data.classId,
      provider: parsed.data.provider,
      model: parsed.data.model,
    });

    return jsonOk(result);
  } catch (error) {
    if (error instanceof SynthesisValidationError) {
      return jsonError(error.message, error.status);
    }

    if (error instanceof LlmRouterError) {
      return jsonError(error.userMessage, error.status, {
        code: error.code,
        provider: error.provider,
        retryAfterSeconds: error.retryAfterSeconds,
      });
    }

    const message =
      error instanceof Error ? error.message : "Error inesperado en la síntesis";
    return jsonError(message, 500);
  }
}
