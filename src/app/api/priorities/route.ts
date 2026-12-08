import { connection } from "next/server";
import { z } from "zod";
import {
  readPrioritiesConfig,
  writePrioritiesConfig,
} from "@/lib/config/priorities";
import { jsonError, jsonOk } from "@/lib/http";

const updateSchema = z.object({
  content: z.string().min(1, "El contenido de prioridades no puede estar vacío."),
});

export async function GET() {
  await connection();
  try {
    const content = await readPrioritiesConfig();
    return jsonOk({ content });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Error al leer config/priorities.md";
    return jsonError(message, 500);
  }
}

export async function PUT(request: Request) {
  try {
    const body = await request.json();
    const parsed = updateSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(parsed.error.issues[0]?.message ?? "Payload inválido", 400);
    }

    const saved = await writePrioritiesConfig(parsed.data.content);
    return jsonOk({ content: saved });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Error al guardar config/priorities.md";
    return jsonError(message, 500);
  }
}
