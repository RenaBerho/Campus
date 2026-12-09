export function formatTimestamp(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `[${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}]`;
}

export function offsetTimestamps(text: string, offsetSeconds: number): string {
  if (offsetSeconds === 0) return text;
  return text.replace(/\[(\d{1,3}):(\d{2})(?::(\d{2}))?\]/g, (_match, a: string, b: string, c: string | undefined) => {
    const total = c !== undefined
      ? Number(a) * 3600 + Number(b) * 60 + Number(c)
      : Number(a) * 60 + Number(b);
    return formatTimestamp(total + offsetSeconds);
  });
}
