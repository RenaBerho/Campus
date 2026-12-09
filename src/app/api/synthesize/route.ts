import { readFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import {
  campusMaterials,
  classes,
  subjects,
  synthesisLogs,
} from "@/db/schema";
import { jsonError, jsonOk, parsePositiveIntId } from "@/lib/http";
import { LlmRouterError } from "@/lib/llm/types";
import {
  synthesizeWithMode,
  type SynthesisMode,
} from "@/lib/synthesis/modes";

const VALID_MODES: SynthesisMode[] = ["local", "cloud-long", "cloud-fast"];

async function loadPrioritiesPrompt(): Promise<string> {
  try {
    const filePath = path.join(process.cwd(), "config", "priorities.md");
    const content = await readFile(filePath, "utf-8");
    if (content.trim()) return content.trim();
  } catch {
    // Fallback si aún no existe config/priorities.md
  }
  return "Eres un asistente académico experto. Sintetiza el material de clase respetando rigor técnico, definiciones, ecuaciones y ejemplos prácticos.";
}

export async function POST(request: NextRequest) {
  let body: {
    classId?: number | string;
    mode?: SynthesisMode;
    provider?: string;
    model?: string;
  };

  try {
    body = await request.json();
  } catch {
    return jsonError("Cuerpo JSON inválido.", 400);
  }

  const classId = parsePositiveIntId(String(body.classId ?? ""));
  if (!classId) return jsonError("ID de clase inválido.", 400);

  const mode: SynthesisMode =
    body.mode && VALID_MODES.includes(body.mode)
      ? body.mode
      : body.provider === "ollama"
        ? "local"
        : body.provider === "gemini"
          ? "cloud-long"
          : "cloud-fast";

  const [classRow] = await db
    .select()
    .from(classes)
    .where(eq(classes.id, classId));

  if (!classRow) return jsonError("Clase no encontrada.", 404);

  const materials = await db
    .select()
    .from(campusMaterials)
    .where(eq(campusMaterials.classId, classId));

  const transcript = (classRow.rawGeminiMd ?? "").trim();
  const materialsBlock = materials
    .filter((m) => m.extractedText && m.extractedText.trim().length > 0)
    .map((m) => `### [${m.type.toUpperCase()}] ${m.title}\n${m.extractedText!.trim()}`)
    .join("\n\n---\n\n");

  if (!transcript && !materialsBlock) {
    return jsonError(
      "No hay .md base ni materiales del campus con texto para sintetizar.",
      400
    );
  }

  const [subjectRow] = classRow.subjectId
    ? await db
        .select()
        .from(subjects)
        .where(eq(subjects.id, classRow.subjectId))
    : [];

  const prioritiesRules = await loadPrioritiesPrompt();
  const systemPrompt = [
    prioritiesRules,
    "",
    `Materia: ${subjectRow?.name ?? "Sin especificar"}`,
    `Clase: ${classRow.title}`,
  ].join("\n");

  const startedAt = Date.now();

  try {
    const result = await synthesizeWithMode({
      mode,
      model: body.model?.trim() || undefined,
      systemPrompt,
      materialsBlock,
      transcript,
    });

    const durationMs = Date.now() - startedAt;

    await db
      .update(classes)
      .set({
        synthesizedMd: result.text,
        synthesisProvider: result.provider as "groq" | "gemini",
        synthesisModel: result.model,
        synthesizedAt: new Date(),
        status: "synthesized",
        lastError: null,
        updatedAt: new Date(),
      })
      .where(eq(classes.id, classId));

    await db.insert(synthesisLogs).values({
      classId,
      provider: result.provider as "groq" | "gemini",
      model: result.model,
      status: "success",
      promptTokens: result.promptTokens ?? null,
      completionTokens: result.completionTokens ?? null,
      durationMs,
      createdAt: new Date(),
    });

    return jsonOk({
      ok: true,
      classId,
      mode,
      provider: result.provider,
      model: result.model,
      synthesizedMd: result.text,
    });
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    let message =
      error instanceof Error ? error.message : "Error inesperado al sintetizar.";
    let code = "SYNTHESIS_ERROR";
    let status = 500;
    const providerUsed =
      mode === "local" ? "ollama" : mode === "cloud-long" ? "gemini" : "groq";

    if (error instanceof LlmRouterError) {
      message = error.userMessage;
      code = error.code;
      status = error.status >= 400 && error.status < 600 ? error.status : 502;
    } else if (message.includes("429") || message.toLowerCase().includes("rate")) {
      code = "RATE_LIMIT";
      status = 429;
    }

    await db
      .update(classes)
      .set({
        lastError: message,
        updatedAt: new Date(),
      })
      .where(eq(classes.id, classId));

    await db
      .insert(synthesisLogs)
      .values({
        classId,
        provider: providerUsed as "groq" | "gemini",
        model: body.model?.trim() || mode,
        status: code === "RATE_LIMIT" ? "rate_limited" : "error",
        errorMessage: message,
        durationMs,
        createdAt: new Date(),
      })
      .catch(() => undefined);

    return NextResponse.json(
      { error: message, code, provider: providerUsed },
      { status }
    );
  }
}