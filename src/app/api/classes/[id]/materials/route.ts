import { and, eq } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { campusMaterials, classes } from "@/db/schema";
import { jsonError, jsonOk, parsePositiveIntId } from "@/lib/http";

const createMaterialSchema = z.object({
  type: z.enum(["pdf", "assignment", "notice", "link", "page_text"]),
  title: z.string().trim().min(1, "El título del material es obligatorio."),
  sourceUrl: z
    .string()
    .trim()
    .url("URL de fuente inválida.")
    .nullable()
    .optional()
    .or(z.literal("")),
  extractedText: z.string().nullable().optional(),
  metadataJson: z.string().nullable().optional(),
});

export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id: rawId } = await ctx.params;
  const classId = parsePositiveIntId(rawId);
  if (!classId) return jsonError("ID de clase inválido.", 400);

  const [classRow] = await db
    .select({ id: classes.id, status: classes.status })
    .from(classes)
    .where(eq(classes.id, classId));

  if (!classRow) return jsonError("Clase no encontrada.", 404);

  const body = await request.json();
  const parsed = createMaterialSchema.safeParse(body);
  if (!parsed.success) {
    return jsonError(parsed.error.issues[0]?.message ?? "Datos inválidos", 400);
  }

  const [material] = await db
    .insert(campusMaterials)
    .values({
      classId,
      type: parsed.data.type,
      title: parsed.data.title,
      sourceUrl: parsed.data.sourceUrl || null,
      extractedText: parsed.data.extractedText?.trim() || null,
      metadataJson: parsed.data.metadataJson ?? null,
    })
    .returning();

  if (classRow.status === "draft") {
    await db
      .update(classes)
      .set({ status: "ingested", updatedAt: new Date() })
      .where(eq(classes.id, classId));
  }

  return jsonOk({ material }, 201);
}

export async function DELETE(
  request: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id: rawId } = await ctx.params;
  const classId = parsePositiveIntId(rawId);
  if (!classId) return jsonError("ID de clase inválido.", 400);

  const materialIdRaw = request.nextUrl.searchParams.get("materialId");
  const materialId = materialIdRaw ? parsePositiveIntId(materialIdRaw) : null;
  if (!materialId) return jsonError("materialId inválido.", 400);

  const [deleted] = await db
    .delete(campusMaterials)
    .where(
      and(
        eq(campusMaterials.id, materialId),
        eq(campusMaterials.classId, classId)
      )
    )
    .returning();

  if (!deleted) return jsonError("Material no encontrado.", 404);
  return jsonOk({ ok: true, deletedId: materialId });
}
