import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "IvanCampus — Síntesis Académica Multi-LLM",
  description:
    "Plataforma local gratuita para integrar material del campus universitario con resúmenes de Gemini bajo matriz de prioridades.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="es" className="dark h-full antialiased">
      <body className="min-h-full flex flex-col bg-zinc-950 text-zinc-100 font-sans selection:bg-emerald-500/30 selection:text-emerald-200">
        {children}
      </body>
    </html>
  );
}
