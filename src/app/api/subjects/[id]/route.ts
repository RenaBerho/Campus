import { desc, eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { classes, subjects } from "@/db/schema";
import { jsonError, jsonOk, parsePositiveIntId } from "@/lib/http";

const updateSubjectSchema = z.object({
  name: z.string().trim().min(1).optional(),
  code: z.string().trim().nullable().optional(),
  campusUrl: z
    .string()
    .trim()
    .url("La URL del campus debe ser válida.")
    .nullable()
    .optional()
    .or(z.literal("")),
  description: z.string().trim().nullable().optional(),
});

export async function GET(
  _request: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id: rawId } = await ctx.params;
  const id = parsePositiveIntId(rawId);
  if (!id) return jsonError("ID de materia inválido.", 400);

  const [subject] = await db
    .select()
    .from(subjects)
    .where(eq(subjects.id, id));

  if (!subject) return jsonError("Materia no encontrada.", 404);

  const subjectClasses = await db
    .select()
    .from(classes)
    .where(eq(classes.subjectId, id))
    .orderBy(desc(classes.updatedAt));

  return jsonOk({ subject, classes: subjectClasses });
}

export async function PATCH(
  request: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id: rawId } = await ctx.params;
  const id = parsePositiveIntId(rawId);
  if (!id) return jsonError("ID de materia inválido.", 400);

  const body = await request.json();
  const parsed = updateSubjectSchema.safeParse(body);
  if (!parsed.success) {
    return jsonError(parsed.error.issues[0]?.message ?? "Datos inválidos", 400);
  }

  const updates: Partial<typeof subjects.$inferInsert> = {
    updatedAt: new Date(),
  };
  if (parsed.data.name !== undefined) updates.name = parsed.data.name;
  if (parsed.data.code !== undefined) updates.code = parsed.data.code || null;
  if (parsed.data.campusUrl !== undefined) {
    updates.campusUrl = parsed.data.campusUrl || null;
  }
  if (parsed.data.description !== undefined) {
    updates.description = parsed.data.description || null;
  }

  const [updated] = await db
    .update(subjects)
    .set(updates)
    .where(eq(subjects.id, id))
    .returning();

  if (!updated) return jsonError("Materia no encontrada.", 404);
  return jsonOk({ subject: updated });
}

export async function DELETE(
  _request: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id: rawId } = await ctx.params;
  const id = parsePositiveIntId(rawId);
  if (!id) return jsonError("ID de materia inválido.", 400);

  const [deleted] = await db
    .delete(subjects)
    .where(eq(subjects.id, id))
    .returning();

  if (!deleted) return jsonError("Materia no encontrada.", 404);
  return jsonOk({ ok: true, deletedId: id });
}
