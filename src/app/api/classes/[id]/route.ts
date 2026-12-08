import { desc, eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import {
  campusMaterials,
  classes,
  subjects,
  synthesisLogs,
} from "@/db/schema";
import { jsonError, jsonOk, parsePositiveIntId } from "@/lib/http";

const updateClassSchema = z.object({
  title: z.string().trim().min(1).optional(),
  classNumber: z.number().int().positive().nullable().optional(),
  campusUrl: z
    .string()
    .trim()
    .url("La URL de la clase debe ser válida.")
    .nullable()
    .optional()
    .or(z.literal("")),
  rawGeminiMd: z.string().nullable().optional(),
  synthesizedMd: z.string().nullable().optional(),
});

export async function GET(
  _request: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id: rawId } = await ctx.params;
  const id = parsePositiveIntId(rawId);
  if (!id) return jsonError("ID de clase inválido.", 400);

  const [classRow] = await db.select().from(classes).where(eq(classes.id, id));
  if (!classRow) return jsonError("Clase no encontrada.", 404);

  const [subject] = await db
    .select()
    .from(subjects)
    .where(eq(subjects.id, classRow.subjectId));

  const materials = await db
    .select()
    .from(campusMaterials)
    .where(eq(campusMaterials.classId, id))
    .orderBy(desc(campusMaterials.createdAt));

  const logs = await db
    .select()
    .from(synthesisLogs)
    .where(eq(synthesisLogs.classId, id))
    .orderBy(desc(synthesisLogs.createdAt))
    .limit(20);

  return jsonOk({
    class: classRow,
    subject: subject ?? null,
    materials,
    logs,
  });
}

export async function PATCH(
  request: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id: rawId } = await ctx.params;
  const id = parsePositiveIntId(rawId);
  if (!id) return jsonError("ID de clase inválido.", 400);

  const body = await request.json();
  const parsed = updateClassSchema.safeParse(body);
  if (!parsed.success) {
    return jsonError(parsed.error.issues[0]?.message ?? "Datos inválidos", 400);
  }

  const updates: Partial<typeof classes.$inferInsert> = {
    updatedAt: new Date(),
  };

  if (parsed.data.title !== undefined) updates.title = parsed.data.title;
  if (parsed.data.classNumber !== undefined) {
    updates.classNumber = parsed.data.classNumber;
  }
  if (parsed.data.campusUrl !== undefined) {
    updates.campusUrl = parsed.data.campusUrl || null;
  }
  if (parsed.data.rawGeminiMd !== undefined) {
    updates.rawGeminiMd = parsed.data.rawGeminiMd;
  }
  if (parsed.data.synthesizedMd !== undefined) {
    updates.synthesizedMd = parsed.data.synthesizedMd;
  }

  const [updated] = await db
    .update(classes)
    .set(updates)
    .where(eq(classes.id, id))
    .returning();

  if (!updated) return jsonError("Clase no encontrada.", 404);
  return jsonOk({ class: updated });
}

export async function DELETE(
  _request: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id: rawId } = await ctx.params;
  const id = parsePositiveIntId(rawId);
  if (!id) return jsonError("ID de clase inválido.", 400);

  const [deleted] = await db
    .delete(classes)
    .where(eq(classes.id, id))
    .returning();

  if (!deleted) return jsonError("Clase no encontrada.", 404);
  return jsonOk({ ok: true, deletedId: id });
}
