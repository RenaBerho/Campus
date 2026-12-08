import { desc, eq, sql } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { campusMaterials, classes, subjects } from "@/db/schema";
import { jsonError, jsonOk, parsePositiveIntId } from "@/lib/http";

const createClassSchema = z.object({
  subjectId: z.number().int().positive("subjectId debe ser positivo."),
  title: z.string().trim().min(1, "El título de la clase es obligatorio."),
  classNumber: z.number().int().positive().nullable().optional(),
  campusUrl: z
    .string()
    .trim()
    .url("La URL de la clase debe ser válida.")
    .nullable()
    .optional()
    .or(z.literal("")),
  rawGeminiMd: z.string().nullable().optional(),
});

export async function GET(request: NextRequest) {
  try {
    const subjectIdParam = request.nextUrl.searchParams.get("subjectId");
    let filterSubjectId: number | null = null;
    if (subjectIdParam !== null) {
      filterSubjectId = parsePositiveIntId(subjectIdParam);
      if (!filterSubjectId) {
        return jsonError("subjectId inválido.", 400);
      }
    }

    const baseQuery = db
      .select({
        id: classes.id,
        subjectId: classes.subjectId,
        subjectName: subjects.name,
        title: classes.title,
        classNumber: classes.classNumber,
        campusUrl: classes.campusUrl,
        synthesisProvider: classes.synthesisProvider,
        synthesisModel: classes.synthesisModel,
        status: classes.status,
        lastError: classes.lastError,
        synthesizedAt: classes.synthesizedAt,
        createdAt: classes.createdAt,
        updatedAt: classes.updatedAt,
        hasRawGeminiMd: sql<boolean>`length(coalesce(${classes.rawGeminiMd}, '')) > 0`.mapWith(Boolean),
        hasSynthesizedMd: sql<boolean>`length(coalesce(${classes.synthesizedMd}, '')) > 0`.mapWith(Boolean),
        materialCount: sql<number>`count(${campusMaterials.id})`.mapWith(Number),
      })
      .from(classes)
      .innerJoin(subjects, eq(classes.subjectId, subjects.id))
      .leftJoin(campusMaterials, eq(campusMaterials.classId, classes.id));

    const rows = filterSubjectId
      ? await baseQuery
          .where(eq(classes.subjectId, filterSubjectId))
          .groupBy(classes.id)
          .orderBy(desc(classes.updatedAt))
      : await baseQuery.groupBy(classes.id).orderBy(desc(classes.updatedAt));

    return jsonOk({ classes: rows });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Error al listar clases";
    return jsonError(message, 500);
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const parsed = createClassSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(parsed.error.issues[0]?.message ?? "Datos inválidos", 400);
    }

    const [subject] = await db
      .select({ id: subjects.id })
      .from(subjects)
      .where(eq(subjects.id, parsed.data.subjectId));

    if (!subject) {
      return jsonError("La materia seleccionada no existe.", 404);
    }

    const now = new Date();
    const [created] = await db
      .insert(classes)
      .values({
        subjectId: parsed.data.subjectId,
        title: parsed.data.title,
        classNumber: parsed.data.classNumber ?? null,
        campusUrl: parsed.data.campusUrl || null,
        rawGeminiMd: parsed.data.rawGeminiMd ?? null,
        status: "draft",
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return jsonOk({ class: created }, 201);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Error al crear clase";
    return jsonError(message, 500);
  }
}
