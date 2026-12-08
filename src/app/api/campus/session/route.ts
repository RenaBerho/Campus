import { connection } from "next/server";
import { z } from "zod";
import {
  clearCampusSession,
  getCampusSessionStatus,
  saveAndCloseCampusLoginSession,
  startCampusLoginSession,
  verifyCampusSession,
} from "@/lib/campus/session";
import { jsonError, jsonOk } from "@/lib/http";

const sessionActionSchema = z.object({
  action: z.enum(["start_login", "save_and_close", "verify"]),
  targetUrl: z
    .string()
    .trim()
    .url("URL objetivo inválida.")
    .optional()
    .or(z.literal("")),
});

export async function GET() {
  await connection();
  try {
    const status = await getCampusSessionStatus();
    return jsonOk(status);
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Error al consultar el estado de sesión del campus";
    return jsonError(message, 500);
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const parsed = sessionActionSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(
        parsed.error.issues[0]?.message ?? "Solicitud inválida",
        400
      );
    }

    const targetUrl = parsed.data.targetUrl || undefined;

    if (parsed.data.action === "start_login") {
      const result = await startCampusLoginSession(targetUrl);
      const status = await getCampusSessionStatus();
      return jsonOk({ ...result, status });
    }

    if (parsed.data.action === "save_and_close") {
      const status = await saveAndCloseCampusLoginSession();
      return jsonOk({ ok: true, status });
    }

    const verification = await verifyCampusSession(targetUrl);
    const status = await getCampusSessionStatus();
    return jsonOk({ ...verification, status });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Error gestionando sesión Playwright del campus";
    return jsonError(message, 500);
  }
}

export async function DELETE() {
  try {
    const status = await clearCampusSession();
    return jsonOk({ ok: true, status });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Error al limpiar la sesión guardada";
    return jsonError(message, 500);
  }
}
