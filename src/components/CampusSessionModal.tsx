"use client";

import {
  CheckCircle2,
  ExternalLink,
  KeyRound,
  Loader2,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import type { CampusSessionStatus } from "@/lib/types/ui";

interface CampusSessionModalProps {
  open: boolean;
  onClose: () => void;
  session: CampusSessionStatus | null;
  onRefresh: () => Promise<void>;
}

export function CampusSessionModal({
  open,
  onClose,
  session,
  onRefresh,
}: CampusSessionModalProps) {
  const [targetUrl, setTargetUrl] = useState(
    session?.campusBaseUrl || "https://www.asignaturas.ing.unlp.edu.ar/"
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: "info" | "success" | "error";
    text: string;
  } | null>(null);

  if (!open) return null;

  async function runAction(
    action: "start_login" | "save_and_close" | "verify"
  ) {
    setBusyAction(action);
    setFeedback(null);
    try {
      const res = await fetch("/api/campus/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, targetUrl }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({
          type: "error",
          text: data.error || "No se pudo completar la acción.",
        });
        return;
      }

      if (action === "start_login") {
        setFeedback({
          type: "info",
          text: "Se abrió Chromium. Inicia sesión manualmente en tu campus (SAML/SSO/Moodle) y luego haz clic en «Guardar sesión y cerrar».",
        });
      } else if (action === "save_and_close") {
        setFeedback({
          type: "success",
          text: "Cookies y storageState guardados localmente (sin contraseñas en texto plano).",
        });
      } else if (action === "verify") {
        setFeedback({
          type: data.authenticated ? "success" : "info",
          text: `${data.pageTitle || data.finalUrl}: ${data.hint}`,
        });
      }

      await onRefresh();
    } catch (err) {
      setFeedback({
        type: "error",
        text: err instanceof Error ? err.message : "Error de red",
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleClearSession() {
    setBusyAction("clear");
    setFeedback(null);
    try {
      const res = await fetch("/api/campus/session", { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json();
        setFeedback({
          type: "error",
          text: data.error || "No se pudo eliminar la sesión.",
        });
        return;
      }
      setFeedback({
        type: "info",
        text: "Archivo de sesión eliminado de storage/auth/.",
      });
      await onRefresh();
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs">
      <div className="w-full max-w-xl rounded-2xl border border-zinc-800 bg-zinc-950 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <KeyRound className="h-4 w-4 text-emerald-400" />
            <h2 className="text-base font-semibold text-zinc-100">
              Sesión Persistente del Campus (Playwright)
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5 text-xs text-zinc-300 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-zinc-400">Estado guardado:</span>
              {session?.hasSessionFile ? (
                <span className="inline-flex items-center gap-1 font-medium text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Activa ({session.cookieCount} cookies · {session.originCount} orígenes)
                </span>
              ) : (
                <span className="text-amber-400">Sin sesión guardada</span>
              )}
            </div>
            {session?.updatedAt ? (
              <div className="flex items-center justify-between text-zinc-400">
                <span>Última actualización:</span>
                <span>{new Date(session.updatedAt).toLocaleString()}</span>
              </div>
            ) : null}
            <div className="flex items-center justify-between text-zinc-400">
              <span>Navegador de login abierto:</span>
              <span>{session?.authBrowserOpen ? "Sí (esperando confirmación)" : "No"}</span>
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-300">
              URL de inicio de sesión o portada del campus
            </label>
            <input
              type="url"
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              placeholder="https://www.asignaturas.ing.unlp.edu.ar/"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
            />
            <p className="mt-1.5 text-xs text-zinc-500">
              Nunca se guardan contraseñas: solo se persiste{" "}
              <code className="font-mono text-zinc-300">storageState</code>{" "}
              localmente en <code className="font-mono text-zinc-300">storage/auth/</code>.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => runAction("start_login")}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
            >
              {busyAction === "start_login" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ExternalLink className="h-3.5 w-3.5" />
              )}
              1. Abrir navegador para login
            </button>

            <button
              type="button"
              disabled={busyAction !== null || !session?.authBrowserOpen}
              onClick={() => runAction("save_and_close")}
              className="inline-flex items-center justify-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2 text-xs font-medium text-emerald-300 transition hover:bg-emerald-500/20 disabled:opacity-40"
            >
              {busyAction === "save_and_close" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5" />
              )}
              2. Guardar sesión y cerrar
            </button>

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => runAction("verify")}
              className="inline-flex items-center justify-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 disabled:opacity-50"
            >
              {busyAction === "verify" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" />
              )}
              Verificar acceso actual
            </button>

            <button
              type="button"
              disabled={busyAction !== null || !session?.hasSessionFile}
              onClick={handleClearSession}
              className="inline-flex items-center justify-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2 text-xs font-medium text-red-300 transition hover:bg-red-500/20 disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Borrar sesión guardada
            </button>
          </div>

          {feedback ? (
            <div
              className={`rounded-lg border px-3.5 py-2.5 text-xs leading-5 ${
                feedback.type === "error"
                  ? "border-red-500/40 bg-red-500/10 text-red-200"
                  : feedback.type === "success"
                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                    : "border-zinc-700 bg-zinc-900 text-zinc-300"
              }`}
            >
              {feedback.text}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
