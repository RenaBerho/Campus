import fs from "node:fs/promises";
import path from "node:path";

export const PRIORITIES_PATH = path.resolve(
  process.cwd(),
  "config",
  "priorities.md"
);

const DEFAULT_PRIORITIES_TEMPLATE = `# Matriz de Prioridades Académicas — Reglas de Síntesis

## 1. Jerarquía de Prioridades
- **P0 (Crítico / Evaluable):** Consignas, fechas, requisitos obligatorios y temas marcados para examen.
- **P1 (Núcleo Conceptual):** Definiciones formales, teoremas y modelos centrales.
- **P2 (Práctica):** Ejercicios resueltos, ejemplos y código visto en clase.
- **P3 (Complementario):** Comentarios secundarios o anécdotas (comprimir).

## 2. Estructura del .md Final
1. Metadatos y Resumen Ejecutivo
2. Alertas P0 (Evaluaciones y Avisos)
3. Desarrollo Estructurado (P1 + P2)
4. Brechas respecto al material oficial del campus
5. Checklist de estudio y autoevaluación
`;

export async function readPrioritiesConfig(): Promise<string> {
  try {
    const content = await fs.readFile(PRIORITIES_PATH, "utf8");
    return content;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      await fs.mkdir(path.dirname(PRIORITIES_PATH), { recursive: true });
      await fs.writeFile(PRIORITIES_PATH, DEFAULT_PRIORITIES_TEMPLATE, "utf8");
      return DEFAULT_PRIORITIES_TEMPLATE;
    }
    throw error;
  }
}

export async function writePrioritiesConfig(content: string): Promise<string> {
  const trimmed = content.trim();
  if (!trimmed) {
    throw new Error("El archivo config/priorities.md no puede estar vacío.");
  }
  await fs.mkdir(path.dirname(PRIORITIES_PATH), { recursive: true });
  await fs.writeFile(PRIORITIES_PATH, `${trimmed}\n`, "utf8");
  return `${trimmed}\n`;
}
