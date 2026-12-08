import { z } from "zod";
import { ingestCampusUrl } from "@/lib/campus/scraper";
import { jsonError, jsonOk } from "@/lib/http";

const ingestSchema = z.object({
  classId: z.number().int().positive("classId debe ser un entero positivo."),
  url: z.string().trim().url("La URL del campus debe ser válida."),
  replaceScraped: z.boolean().optional(),
  followSubpages: z.boolean().optional(),
  maxPdfs: z.number().int().min(0).max(15).optional(),
  maxSubpages: z.number().int().min(0).max(12).optional(),
});

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const parsed = ingestSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(
        parsed.error.issues[0]?.message ?? "Datos de ingesta inválidos",
        400
      );
    }

    const result = await ingestCampusUrl(parsed.data);

    if (result.requiresAuth) {
      return jsonOk(result, 401);
    }

    return jsonOk(result);
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Error al ingestar contenido del campus";
    const status = message.includes("No se encontró la clase") ? 404 : 500;
    return jsonError(message, status);
  }
}
