import { eq } from "drizzle-orm";
import { db } from "@/db";
import {
  campusMaterials,
  classes,
  subjects,
  synthesisLogs,
} from "@/db/schema";
import { readPrioritiesConfig } from "@/lib/config/priorities";
import { generateWithRouter } from "@/lib/llm/router";
import {
  getDefaultModelForProvider,
  type LlmProviderId,
  LlmRouterError,
} from "@/lib/llm/types";
import { buildSynthesisPrompt } from "./prompt";

export interface RunSynthesisParams {
  classId: number;
  provider: LlmProviderId;
  model?: string;
}

export interface RunSynthesisSuccess {
  ok: true;
  classId: number;
  provider: LlmProviderId;
  model: string;
  synthesizedMd: string;
  promptTokens: number | null;
  completionTokens: number | null;
  estimatedInputTokens: number;
  durationMs: number;
}

export class SynthesisValidationError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "SynthesisValidationError";
    this.status = status;
  }
}

export async function runClassSynthesis(
  params: RunSynthesisParams
): Promise<RunSynthesisSuccess> {
  const [classRow] = await db
    .select()
    .from(classes)
    .where(eq(classes.id, params.classId));

  if (!classRow) {
    throw new SynthesisValidationError(
      `No se encontró la clase con id=${params.classId}.`,
      404
    );
  }

  const [subjectRow] = await db
    .select()
    .from(subjects)
    .where(eq(subjects.id, classRow.subjectId));

  if (!subjectRow) {
    throw new SynthesisValidationError(
      `No se encontró la materia asociada (id=${classRow.subjectId}).`,
      404
    );
  }

  const materials = await db
    .select()
    .from(campusMaterials)
    .where(eq(campusMaterials.classId, classRow.id));

  const rawGeminiMd = classRow.rawGeminiMd?.trim() ?? "";
  if (!rawGeminiMd && materials.length === 0) {
    throw new SynthesisValidationError(
      "Debes cargar el resumen .md de Gemini o ingestar al menos un material del campus antes de sintetizar.",
      400
    );
  }

  const prioritiesMd = await readPrioritiesConfig();
  const prompt = buildSynthesisPrompt({
    subjectName: subjectRow.name,
    classTitle: classRow.title,
    classCampusUrl: classRow.campusUrl,
    prioritiesMd,
    rawGeminiMd,
    materials,
  });

  const resolvedModel =
    params.model?.trim() || getDefaultModelForProvider(params.provider);

  const startedAt = Date.now();

  try {
    const result = await generateWithRouter({
      provider: params.provider,
      model: resolvedModel,
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      temperature: 0.2,
      maxOutputTokens: 65536,
    });

    const now = new Date();

    await db
      .update(classes)
      .set({
        synthesizedMd: result.content,
        synthesisProvider: result.provider,
        synthesisModel: result.model,
        status: "synthesized",
        lastError: null,
        synthesizedAt: now,
        updatedAt: now,
      })
      .where(eq(classes.id, classRow.id));

    await db.insert(synthesisLogs).values({
      classId: classRow.id,
      provider: result.provider,
      model: result.model,
      status: "success",
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens,
      durationMs: result.durationMs,
      errorMessage: null,
    });

    return {
      ok: true,
      classId: classRow.id,
      provider: result.provider,
      model: result.model,
      synthesizedMd: result.content,
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens,
      estimatedInputTokens: prompt.estimatedInputTokens,
      durationMs: result.durationMs,
    };
  } catch (error) {
    const durationMs = Date.now() - startedAt;

    if (error instanceof LlmRouterError) {
      const logStatus =
        error.code === "RATE_LIMIT" ? "rate_limited" : "error";

      await db.insert(synthesisLogs).values({
        classId: classRow.id,
        provider: error.provider,
        model: resolvedModel,
        status: logStatus,
        promptTokens: null,
        completionTokens: null,
        durationMs,
        errorMessage: error.userMessage,
      });

      await db
        .update(classes)
        .set({
          lastError: error.userMessage,
          status: classRow.synthesizedMd ? classRow.status : "error",
          updatedAt: new Date(),
        })
        .where(eq(classes.id, classRow.id));
    }

    throw error;
  }
}
