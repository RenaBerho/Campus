import { sql } from "drizzle-orm";
import { connection } from "next/server";
import { db } from "@/db";
import { getEnvStatus } from "@/lib/env";
import { jsonError, jsonOk } from "@/lib/http";
import { LLM_MODELS } from "@/lib/llm/types";

export async function GET() {
  await connection();
  try {
    db.run(sql`SELECT 1`);
    const env = getEnvStatus();

    return jsonOk({
      ok: true,
      database: "connected",
      env,
      models: LLM_MODELS,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Error al verificar estado";
    return jsonError(message, 500);
  }
}
