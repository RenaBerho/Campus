/**
 * Tope de tokens de salida que se le pide a los modelos (Gemini y Groq).
 * Si un modelo rechaza ese valor porque su máximo real es menor, se baja al
 * límite que informa el propio proveedor (o al siguiente escalón) y se reintenta,
 * así siempre se usa el máximo que el modelo acepta sin hardcodear cada caso.
 */
export const MAX_OUTPUT_TOKENS_REQUEST = 65536;

const OUTPUT_CAP_LADDER = [65536, 32768, 16384, 8192] as const;
const MIN_REASONABLE_CAP = 1024;

const OUTPUT_CAP_ERROR_PATTERN =
  /max_completion_tokens|max_tokens|maxOutputTokens|max output tokens|output token/i;

export function isOutputCapError(message: string): boolean {
  return OUTPUT_CAP_ERROR_PATTERN.test(message);
}

function parseLimitFromMessage(message: string): number | null {
  // Groq: "... must be less than or equal to `40960` ..."
  const lessOrEqual = message.match(/less than or equal to\s+`?(\d{4,7})`?/i);
  if (lessOrEqual) return Number(lessOrEqual[1]);

  // Gemini: "... supported range is from 1 (inclusive) to 65537 (exclusive)."
  const exclusive = message.match(/(\d{4,7})\s*\(exclusive\)/i);
  if (exclusive) return Number(exclusive[1]) - 1;

  const inclusive = message.match(/to\s+(\d{4,7})\s*\(inclusive\)/i);
  if (inclusive) return Number(inclusive[1]);

  const maximum = message.match(/maximum(?: value)?(?: is| of)?\s+`?(\d{4,7})`?/i);
  if (maximum) return Number(maximum[1]);

  return null;
}

/**
 * Devuelve el próximo tope a probar (siempre menor al actual) o null si ya no
 * quedan escalones por bajar.
 */
export function nextOutputCap(current: number, errorMessage: string): number | null {
  const reported = parseLimitFromMessage(errorMessage);
  if (reported && reported >= MIN_REASONABLE_CAP && reported < current) {
    return reported;
  }
  const lower = OUTPUT_CAP_LADDER.find((step) => step < current);
  return lower ?? null;
}
