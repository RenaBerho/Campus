import type { CampusMaterial } from "@/db/schema";
import { estimateTokenCount } from "@/lib/llm/types";

export interface SynthesisPromptInput {
  subjectName: string;
  classTitle: string;
  classCampusUrl?: string | null;
  prioritiesMd: string;
  rawGeminiMd: string;
  materials: CampusMaterial[];
}

export interface BuiltSynthesisPrompt {
  systemPrompt: string;
  userPrompt: string;
  estimatedInputTokens: number;
}

const MATERIAL_TYPE_LABELS: Record<string, string> = {
  notice: "AVISO DEL CAMPUS",
  assignment: "CONSIGNA / ENTREGA",
  pdf: "DOCUMENTO PDF",
  link: "ENLACE / RECURSO",
  page_text: "CONTENIDO DE PÁGINA DEL CAMPUS",
};

function formatMaterialsSection(materials: CampusMaterial[]): string {
  if (materials.length === 0) {
    return "_No se adjuntaron materiales complementarios del campus para esta clase todavía._";
  }

  return materials
    .map((m, idx) => {
      const label = MATERIAL_TYPE_LABELS[m.type] ?? m.type.toUpperCase();
      const lines = [
        `### Fuente Campus #${idx + 1} [${label}]: ${m.title}`,
      ];
      if (m.sourceUrl) {
        lines.push(`- URL: ${m.sourceUrl}`);
      }
      if (m.extractedText?.trim()) {
        lines.push("", m.extractedText.trim());
      } else {
        lines.push("- _(Sin texto extraído; solo referencia/enlace)_");
      }
      return lines.join("\n");
    })
    .join("\n\n---\n\n");
}

export function buildSynthesisPrompt(
  input: SynthesisPromptInput
): BuiltSynthesisPrompt {
  const systemPrompt = [
    "Eres un Arquitecto de Conocimiento Académico especializado en sintetizar apuntes de clase.",
    "Tu tarea es cruzar el material oficial extraído del campus universitario con el resumen crudo generado por Gemini a partir del video de la clase, aplicando ESTRICTAMENTE la Matriz de Prioridades vigente.",
    "",
    "REGLAS INQUEBRANTABLES:",
    "1. Responde únicamente en Markdown limpio y bien estructurado en español, listo para lectura técnica y exportación a archivo .md.",
    "2. No inventes fechas, bibliografía, consignas ni definiciones que no estén presentes en las fuentes entregadas.",
    "3. Si existe contradicción entre el video (resumen de Gemini) y un aviso/consigna oficial del campus, prevalece el campus y debes señalar la discrepancia en Alertas P0.",
    "4. Conserva el desarrollo técnico completo de P1/P2: no omitas demostraciones, ecuaciones paso a paso, cálculos, convenciones de signos ni ejercicios resueltos. Reordena por prioridad, pero nunca recortes ni condenses su desarrollo.",
    "5. Utiliza el máximo presupuesto de salida disponible y evita respuestas prematuras o resúmenes internos.",
    "6. Sigue fielmente las reglas y la estructura definidas a continuación:",
    "",
    "=== MATRIZ DE PRIORIDADES (config/priorities.md) ===",
    input.prioritiesMd.trim(),
    "=== FIN MATRIZ DE PRIORIDADES ===",
  ].join("\n");

  const materialsBlock = formatMaterialsSection(input.materials);
  const rawMdBlock = input.rawGeminiMd.trim()
    ? input.rawGeminiMd.trim()
    : "_No se cargó resumen crudo de Gemini para esta clase._";

  const userPrompt = [
    `# Contexto de la Clase`,
    `- **Materia:** ${input.subjectName}`,
    `- **Clase:** ${input.classTitle}`,
    input.classCampusUrl
      ? `- **URL del Campus:** ${input.classCampusUrl}`
      : null,
    `- **Fecha de Síntesis:** ${new Date().toISOString().slice(0, 10)}`,
    "",
    "---",
    "",
    "## FUENTE A — Material Complementario del Campus",
    materialsBlock,
    "",
    "---",
    "",
    "## FUENTE B — Resumen Crudo de Gemini (Video de la Clase)",
    rawMdBlock,
    "",
    "---",
    "",
    "Genera ahora el documento `.md` final sintetizado respetando todas las secciones y prioridades indicadas en el sistema.",
  ]
    .filter((line) => line !== null)
    .join("\n");

  return {
    systemPrompt,
    userPrompt,
    estimatedInputTokens: estimateTokenCount(`${systemPrompt}\n${userPrompt}`),
  };
}
