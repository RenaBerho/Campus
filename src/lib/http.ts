import { NextResponse } from "next/server";

export function jsonOk<T>(data: T, status = 200) {
  return NextResponse.json(data, { status });
}

export function jsonError(
  message: string,
  status = 400,
  extra?: Record<string, unknown>
) {
  return NextResponse.json(
    { error: message, ...extra },
    { status }
  );
}

export function parsePositiveIntId(rawId: string): number | null {
  const num = Number(rawId);
  if (!Number.isInteger(num) || num <= 0) {
    return null;
  }
  return num;
}
