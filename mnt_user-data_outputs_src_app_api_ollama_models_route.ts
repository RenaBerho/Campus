import { listOllamaModels } from "@/lib/synthesis/modes";
import { NextResponse } from "next/server";

export async function GET() {
  const info = await listOllamaModels();
  return NextResponse.json(info);
}
