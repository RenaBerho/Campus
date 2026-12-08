import { desc, sql } from "drizzle-orm";
import { connection } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { classes, subjects } from "@/db/schema";
import { jsonError, jsonOk } from "@/lib/http";

const createSubjectSchema = z.object({
  name: z.string().trim().min(1, "El nombre de la materia es obligatorio."),
  code: z.string().trim().optional().nullable(),
  campusUrl: z
    .string()
    .trim()
    .url("La URL del campus debe ser válida.")
    .optional()
    .nullable()
    .or(z.literal("")),
  description: z.string().trim().optional().nullable(),
});

export async function GET() {
  await connection();
  try {
    const rows = await db
      .select({
        id: subjects.id,
        name: subjects.name,
        code: subjects.code,
        campusUrl: subjects.campusUrl,
        description: subjects.description,
        createdAt: subjects.createdAt,
        updatedAt: subjects.updatedAt,
        classCount: sql<number>`count(${classes.id})`.mapWith(Number),
      })
      .from(subjects)
      .leftJoin(classes, sql`${classes.subjectId} = ${subjects.id}`)
      .groupBy(subjects.id)
      .orderBy(desc(subjects.updatedAt));

    return jsonOk({ subjects: rows });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Error al listar materias";
    return jsonError(message, 500);
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const parsed = createSubjectSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(parsed.error.issues[0]?.message ?? "Datos inválidos", 400);
    }

    const now = new Date();
    const [created] = await db
      .insert(subjects)
      .values({
        name: parsed.data.name,
        code: parsed.data.code || null,
        campusUrl: parsed.data.campusUrl || null,
        description: parsed.data.description || null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return jsonOk({ subject: created }, 201);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Error al crear materia";
    return jsonError(message, 500);
  }
}
