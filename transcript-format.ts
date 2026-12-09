/** Devuelve "[mm:ss]". Los minutos pasan de 59 en clases largas (ej. [95:07]). */
export function formatTimestamp(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `[${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}]`;
}

/**
 * Suma `offsetSeconds` a todas las marcas [mm:ss] o [hh:mm:ss] de un texto.
 * Sirve para que los tramos transcriptos por separado queden con tiempo absoluto de la clase.
 */
export function offsetTimestamps(text: string, offsetSeconds: number): string {
  if (offsetSeconds === 0) return text;
  return text.replace(
    /\[(\d{1,3}):(\d{2})(?::(\d{2}))?\]/g,
    (_match, a: string, b: string, c: string | undefined) => {
      const total =
        c !== undefined
          ? Number(a) * 3600 + Number(b) * 60 + Number(c)
          : Number(a) * 60 + Number(b);
      return formatTimestamp(total + offsetSeconds);
    }
  );
}