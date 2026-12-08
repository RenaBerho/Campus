# Matriz de Prioridades Académicas — Reglas de Síntesis

Este archivo define las reglas que el motor de síntesis utilizará para cruzar el **material oficial del campus** (consignas, PDFs, avisos y enlaces) con el **resumen base de Gemini** (extraído del video de la clase).

Puedes editar este archivo en cualquier momento; cada nueva síntesis leerá la versión vigente de estas instrucciones.

---

## 1. Jerarquía de Prioridades

### [P0 — Crítico / Evaluable]
- Consignas de trabajos prácticos, parciales, finales, fechas límite y criterios de evaluación mencionados en el campus o por el docente.
- Temas que el docente marque explícitamente como *"entra en el examen"*, *"fundamental"*, *"obligatorio"* o *"pregunta típica"*.
- Discrepancias o aclaraciones entre el video de la clase y los documentos/avisos oficiales del campus (el campus oficial prevalece ante cambios de fechas o requisitos).

### [P1 — Núcleo Conceptual]
- Definiciones formales, teoremas, principios, modelos teóricos y fórmulas centrales explicadas en la clase.
- Conceptos que aparecen **tanto** en el PDF/material del campus **como** en la explicación de la clase (alta intersección = máxima relevancia).
- Relación del tema actual con unidades previas o posteriores de la materia.

### [P2 — Práctica y Aplicación]
- Ejercicios resueltos en clase, demostraciones paso a paso, fragmentos de código, diagramas de flujo o casos de estudio.
- Procedimientos recomendados por la cátedra y errores comunes advertidos por el docente.

### [P3 — Contexto Complementario (Comprimible)]
- Anécdotas, digresiones, comentarios logísticos menores ya resueltos o contexto histórico no evaluable.
- Resumir en 1–2 viñetas breves o descartar si el contexto es extenso.

---

## 2. Reglas de Cruce (Campus + Video Gemini)
1. **Validación cruzada:** Si un tema está en el PDF del campus pero fue omitido o resumido superficialmente en el video, destacarlo en una sección de *Temas del Material Oficial a Revisar*.
2. **Fidelidad técnica:** Conservar nombres exactos de variables, comandos, autores, normativas o citas mencionadas. No inventar bibliografía ni datos ausentes en las fuentes.
3. **Resolución de conflictos:** Si hay contradicción entre lo dicho oralmente en el video y un aviso escrito posterior del campus, señalar ambos y marcar el aviso del campus como fuente vigente.

---

## 3. Estructura Obligatoria del `.md` Final
El documento sintetizado debe entregarse en español, con Markdown limpio y optimizado para lectura técnica y exportación:

1. **Encabezado y Metadatos:** Materia, título de la clase, fecha de síntesis y fuentes cruzadas.
2. **Resumen Ejecutivo (3–5 líneas):** Qué se vio y por qué importa.
3. **Alertas P0 — Evaluaciones, Entregas y Avisos del Campus:** Lista accionable con fechas y requisitos.
4. **Desarrollo Estructurado (P1 + P2):** Secciones claras por tema, combinando explicación de la clase con definiciones/citas del material del campus.
5. **Brechas / Material Oficial No Cubierto en el Video:** Puntos clave de los PDFs/consignas del campus que requieren lectura directa.
6. **Checklist de Estudio y Preguntas de Autoevaluación:** 3 a 5 preguntas tipo examen basadas estrictamente en P0/P1.
