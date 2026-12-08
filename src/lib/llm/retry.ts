export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parses `retry-after` (seconds or HTTP-date) or duration strings like "4.5s", "1m2s", "500ms".
 */
export function parseRetryAfterSeconds(headers: Headers): number | null {
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const asNumber = Number(retryAfter);
    if (!Number.isNaN(asNumber) && asNumber >= 0) {
      return Math.ceil(asNumber);
    }
    const asDate = Date.parse(retryAfter);
    if (!Number.isNaN(asDate)) {
      const diffSec = Math.ceil((asDate - Date.now()) / 1000);
      return diffSec > 0 ? diffSec : 1;
    }
  }

  const groqReset =
    headers.get("x-ratelimit-reset-tokens") ??
    headers.get("x-ratelimit-reset-requests");
  if (groqReset) {
    const minMatch = groqReset.match(/(\d+(?:\.\d+)?)m(?!s)/i);
    const secMatch = groqReset.match(/(\d+(?:\.\d+)?)s/i);
    const msMatch = groqReset.match(/(\d+(?:\.\d+)?)ms/i);
    let totalSec = 0;
    if (minMatch) totalSec += Number(minMatch[1]) * 60;
    if (secMatch) totalSec += Number(secMatch[1]);
    if (msMatch) totalSec += Number(msMatch[1]) / 1000;
    if (totalSec > 0) {
      return Math.ceil(totalSec);
    }
  }

  return null;
}
