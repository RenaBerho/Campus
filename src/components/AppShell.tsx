"use client";

import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  FolderPlus,
  KeyRound,
  Layers,
  Menu,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  CampusSessionStatus,
  ClassListItem,
  HealthResponse,
  SubjectListItem,
} from "@/lib/types/ui";
import { CampusSessionModal } from "./CampusSessionModal";
import { ClassWorkspace } from "./ClassWorkspace";
import { PrioritiesModal } from "./PrioritiesModal";

const STATUS_DOT: Record<ClassListItem["status"], string> = {
  draft: "bg-zinc-500",
  ingested: "bg-sky-400",
  synthesized: "bg-emerald-400",
  error: "bg-red-400",
};

export function AppShell() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [session, setSession] = useState<CampusSessionStatus | null>(null);
  const [subjects, setSubjects] = useState<SubjectListItem[]>([]);
  const [classes, setClasses] = useState<ClassListItem[]>([]);
  const [selectedClassId, setSelectedClassId] = useState<number | null>(null);
  const [expandedSubjects, setExpandedSubjects] = useState<
    Record<number, boolean>
  >({});

  // Mobile sidebar drawer
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // Modals
  const [sessionModalOpen, setSessionModalOpen] = useState(false);
  const [prioritiesModalOpen, setPrioritiesModalOpen] = useState(false);

  // Create Subject inline form
  const [showNewSubject, setShowNewSubject] = useState(false);
  const [newSubName, setNewSubName] = useState("");
  const [newSubCode, setNewSubCode] = useState("");
  const [newSubUrl, setNewSubUrl] = useState("");
  const [creatingSub, setCreatingSub] = useState(false);

  // Create Class inline form per subjectId
  const [newClassSubjectId, setNewClassSubjectId] = useState<number | null>(
    null
  );
  const [newClassTitle, setNewClassTitle] = useState("");
  const [newClassUrl, setNewClassUrl] = useState("");
  const [creatingClass, setCreatingClass] = useState(false);

  const refreshSidebarData = useCallback(async () => {
    const [healthRes, sessionRes, subjectsRes, classesRes] = await Promise.all([
      fetch("/api/health"),
      fetch("/api/campus/session"),
      fetch("/api/subjects"),
      fetch("/api/classes"),
    ]);

    if (healthRes.ok) {
      setHealth((await healthRes.json()) as HealthResponse);
    }
    if (sessionRes.ok) {
      setSession((await sessionRes.json()) as CampusSessionStatus);
    }
    if (subjectsRes.ok) {
      const subData = await subjectsRes.json();
      const loadedSubjects = (subData.subjects ?? []) as SubjectListItem[];
      setSubjects(loadedSubjects);
      setExpandedSubjects((prev) => {
        const next = { ...prev };
        for (const s of loadedSubjects) {
          if (next[s.id] === undefined) next[s.id] = true;
        }
        return next;
      });
    }
    if (classesRes.ok) {
      const clsData = await classesRes.json();
      const loadedClasses = (clsData.classes ?? []) as ClassListItem[];
      setClasses(loadedClasses);
      setSelectedClassId((prev) => {
        if (prev && loadedClasses.some((c) => c.id === prev)) return prev;
        return loadedClasses[0]?.id ?? null;
      });
    }
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      const [healthRes, sessionRes, subjectsRes, classesRes] =
        await Promise.all([
          fetch("/api/health"),
          fetch("/api/campus/session"),
          fetch("/api/subjects"),
          fetch("/api/classes"),
        ]);

      if (!active) return;

      if (healthRes.ok) {
        setHealth((await healthRes.json()) as HealthResponse);
      }
      if (sessionRes.ok) {
        setSession((await sessionRes.json()) as CampusSessionStatus);
      }
      if (subjectsRes.ok) {
        const subData = await subjectsRes.json();
        const loadedSubjects = (subData.subjects ?? []) as SubjectListItem[];
        setSubjects(loadedSubjects);
        setExpandedSubjects((prev) => {
          const next = { ...prev };
          for (const s of loadedSubjects) {
            if (next[s.id] === undefined) next[s.id] = true;
          }
          return next;
        });
      }
      if (classesRes.ok) {
        const clsData = await classesRes.json();
        const loadedClasses = (clsData.classes ?? []) as ClassListItem[];
        setClasses(loadedClasses);
        setSelectedClassId((prev) => {
          if (prev && loadedClasses.some((c) => c.id === prev)) return prev;
          return loadedClasses[0]?.id ?? null;
        });
      }
    })();

    return () => {
      active = false;
    };
  }, []);

  const classesBySubject = useMemo(() => {
    const map = new Map<number, ClassListItem[]>();
    for (const c of classes) {
      const list = map.get(c.subjectId) ?? [];
      list.push(c);
      map.set(c.subjectId, list);
    }
    return map;
  }, [classes]);

  async function handleCreateSubject(e: React.FormEvent) {
    e.preventDefault();
    if (!newSubName.trim()) return;
    setCreatingSub(true);
    try {
      const res = await fetch("/api/subjects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: newSubName.trim(),
          code: newSubCode.trim() || null,
          campusUrl: newSubUrl.trim() || null,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        setNewSubName("");
        setNewSubCode("");
        setNewSubUrl("");
        setShowNewSubject(false);
        setExpandedSubjects((prev) => ({ ...prev, [data.subject.id]: true }));
        setNewClassSubjectId(data.subject.id);
        await refreshSidebarData();
      }
    } finally {
      setCreatingSub(false);
    }
  }

  async function handleDeleteSubject(subjectId: number) {
    const res = await fetch(`/api/subjects/${subjectId}`, { method: "DELETE" });
    if (res.ok) {
      await refreshSidebarData();
    }
  }

  async function handleCreateClass(e: React.FormEvent, subjectId: number) {
    e.preventDefault();
    if (!newClassTitle.trim()) return;
    setCreatingClass(true);
    try {
      const res = await fetch("/api/classes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subjectId,
          title: newClassTitle.trim(),
          campusUrl: newClassUrl.trim() || null,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        setNewClassTitle("");
        setNewClassUrl("");
        setNewClassSubjectId(null);
        await refreshSidebarData();
        setSelectedClassId(data.class.id);
        setSidebarOpen(false);
      }
    } finally {
      setCreatingClass(false);
    }
  }

  async function handleDeleteClass(classId: number) {
    const res = await fetch(`/api/classes/${classId}`, { method: "DELETE" });
    if (res.ok) {
      await refreshSidebarData();
    }
  }

  const sidebarContent = (
    <div className="flex h-full flex-col bg-zinc-950 border-r border-zinc-800">
      {/* Brand */}
      <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3.5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-400">
            <Sparkles className="h-4 w-4" />
          </div>
          <div>
            <span className="block text-sm font-semibold tracking-tight text-zinc-100">
              IvanCampus
            </span>
            <span className="block text-[11px] text-zinc-500">
              Síntesis Local $0
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setSidebarOpen(false)}
          className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 lg:hidden"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* API Status Pills */}
      <div className="flex items-center gap-1.5 border-b border-zinc-800/80 px-4 py-2 text-[11px]">
        <span
          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 border ${
            health?.env.hasGroqKey
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
              : "border-zinc-800 bg-zinc-900 text-zinc-500"
          }`}
        >
          Groq
        </span>
        <span
          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 border ${
            health?.env.hasGeminiKey
              ? "border-sky-500/30 bg-sky-500/10 text-sky-300"
              : "border-zinc-800 bg-zinc-900 text-zinc-500"
          }`}
        >
          Gemini
        </span>
        <span
          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 border ${
            session?.hasSessionFile
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
              : "border-amber-500/30 bg-amber-500/10 text-amber-300"
          }`}
        >
          {session?.hasSessionFile ? "Campus Auth" : "Sin cookies"}
        </span>
      </div>

      {/* Subjects Header + Add */}
      <div className="flex items-center justify-between px-4 pt-4 pb-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
          Materias y Clases
        </span>
        <button
          type="button"
          onClick={() => setShowNewSubject((v) => !v)}
          className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800"
        >
          <FolderPlus className="h-3 w-3 text-emerald-400" />
          Materia
        </button>
      </div>

      {/* New Subject Inline Form */}
      {showNewSubject ? (
        <form
          onSubmit={handleCreateSubject}
          className="mx-3 mb-3 rounded-xl border border-zinc-800 bg-zinc-900/80 p-3 space-y-2"
        >
          <input
            type="text"
            required
            value={newSubName}
            onChange={(e) => setNewSubName(e.target.value)}
            placeholder="Nombre (ej: Sistemas Distribuidos)"
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
          />
          <input
            type="text"
            value={newSubCode}
            onChange={(e) => setNewSubCode(e.target.value)}
            placeholder="Código opcional (ej: I104)"
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
          />
          <input
            type="url"
            value={newSubUrl}
            onChange={(e) => setNewSubUrl(e.target.value)}
            placeholder="URL del curso en campus (opcional)"
            className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
          />
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setShowNewSubject(false)}
              className="rounded px-2 py-1 text-[11px] text-zinc-400 hover:text-zinc-200"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={creatingSub}
              className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
            >
              {creatingSub ? "..." : "Crear"}
            </button>
          </div>
        </form>
      ) : null}

      {/* Subjects & Classes Tree */}
      <div className="flex-1 overflow-y-auto px-2 pb-4 space-y-1.5">
        {subjects.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-zinc-500">
            Crea tu primera materia para comenzar.
          </div>
        ) : (
          subjects.map((sub) => {
            const subClasses = classesBySubject.get(sub.id) ?? [];
            const isExpanded = expandedSubjects[sub.id] ?? true;

            return (
              <div key={sub.id} className="rounded-lg">
                <div className="group flex items-center justify-between rounded-lg px-2 py-1.5 hover:bg-zinc-900/70">
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedSubjects((prev) => ({
                        ...prev,
                        [sub.id]: !isExpanded,
                      }))
                    }
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    {isExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                    )}
                    <BookOpen className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    <span className="truncate text-xs font-medium text-zinc-200">
                      {sub.name}
                    </span>
                  </button>

                  <div className="flex items-center gap-0.5 opacity-80 group-hover:opacity-100">
                    <button
                      type="button"
                      title="Agregar clase"
                      onClick={() => {
                        setExpandedSubjects((prev) => ({
                          ...prev,
                          [sub.id]: true,
                        }));
                        setNewClassSubjectId(
                          newClassSubjectId === sub.id ? null : sub.id
                        );
                        setNewClassUrl(sub.campusUrl ?? "");
                      }}
                      className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-emerald-400"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title="Eliminar materia"
                      onClick={() => handleDeleteSubject(sub.id)}
                      className="rounded p-1 text-zinc-500 hover:bg-red-500/10 hover:text-red-400"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>

                {isExpanded ? (
                  <div className="ml-4 mt-0.5 space-y-0.5 border-l border-zinc-800/80 pl-2">
                    {newClassSubjectId === sub.id ? (
                      <form
                        onSubmit={(e) => handleCreateClass(e, sub.id)}
                        className="my-1.5 rounded-lg border border-zinc-800 bg-zinc-900/90 p-2.5 space-y-2"
                      >
                        <input
                          type="text"
                          required
                          autoFocus
                          value={newClassTitle}
                          onChange={(e) => setNewClassTitle(e.target.value)}
                          placeholder="Título (ej: Clase 01 - Introducción)"
                          className="w-full rounded border border-zinc-800 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
                        />
                        <input
                          type="url"
                          value={newClassUrl}
                          onChange={(e) => setNewClassUrl(e.target.value)}
                          placeholder="URL clase en campus (opcional)"
                          className="w-full rounded border border-zinc-800 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
                        />
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setNewClassSubjectId(null)}
                            className="px-2 py-0.5 text-[11px] text-zinc-400"
                          >
                            Cancelar
                          </button>
                          <button
                            type="submit"
                            disabled={creatingClass}
                            className="rounded bg-emerald-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-emerald-500"
                          >
                            {creatingClass ? "..." : "Agregar"}
                          </button>
                        </div>
                      </form>
                    ) : null}

                    {subClasses.length === 0 && newClassSubjectId !== sub.id ? (
                      <button
                        type="button"
                        onClick={() => {
                          setNewClassSubjectId(sub.id);
                          setNewClassUrl(sub.campusUrl ?? "");
                        }}
                        className="w-full rounded px-2 py-1 text-left text-[11px] text-zinc-500 hover:text-zinc-300"
                      >
                        + Agregar primera clase
                      </button>
                    ) : (
                      subClasses.map((cls) => {
                        const isSelected = selectedClassId === cls.id;
                        return (
                          <div
                            key={cls.id}
                            className={`group flex items-center justify-between rounded-md px-2 py-1.5 text-xs transition ${
                              isSelected
                                ? "bg-emerald-500/15 text-emerald-200 border border-emerald-500/30"
                                : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200 border border-transparent"
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedClassId(cls.id);
                                setSidebarOpen(false);
                              }}
                              className="flex min-w-0 flex-1 items-center gap-2 text-left"
                            >
                              <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                  STATUS_DOT[cls.status]
                                }`}
                              />
                              <span className="truncate">{cls.title}</span>
                            </button>

                            <button
                              type="button"
                              title="Eliminar clase"
                              onClick={() => handleDeleteClass(cls.id)}
                              className="opacity-0 group-hover:opacity-100 rounded p-0.5 text-zinc-500 hover:text-red-400"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {/* Bottom Controls */}
      <div className="border-t border-zinc-800 p-3 space-y-2">
        <button
          type="button"
          onClick={() => setSessionModalOpen(true)}
          className="flex w-full items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-2 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800"
        >
          <span className="inline-flex items-center gap-2">
            <KeyRound className="h-3.5 w-3.5 text-emerald-400" />
            Sesión del Campus
          </span>
          <span
            className={`h-2 w-2 rounded-full ${
              session?.hasSessionFile ? "bg-emerald-400" : "bg-amber-400"
            }`}
          />
        </button>

        <button
          type="button"
          onClick={() => setPrioritiesModalOpen(true)}
          className="flex w-full items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-2 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800"
        >
          <SlidersHorizontal className="h-3.5 w-3.5 text-sky-400" />
          Matriz de Prioridades (.md)
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex h-screen w-full overflow-hidden bg-zinc-950 text-zinc-100">
      {/* Desktop Sidebar */}
      <aside className="hidden w-76 shrink-0 lg:block">{sidebarContent}</aside>

      {/* Mobile Sidebar Overlay */}
      {sidebarOpen ? (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div className="w-76 h-full">{sidebarContent}</div>
          <div
            className="flex-1 bg-black/60"
            onClick={() => setSidebarOpen(false)}
          />
        </div>
      ) : null}

      {/* Main Workspace */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Mobile Top Bar */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5 lg:hidden">
          <button
            type="button"
            onClick={() => setSidebarOpen(true)}
            className="inline-flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200"
          >
            <Menu className="h-4 w-4" />
            Materias
          </button>
          <span className="text-xs font-semibold text-zinc-300">
            IvanCampus
          </span>
        </div>

        {selectedClassId ? (
          <ClassWorkspace
            key={selectedClassId}
            classId={selectedClassId}
            health={health}
            onClassUpdated={refreshSidebarData}
            onOpenSessionModal={() => setSessionModalOpen(true)}
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
            <div className="max-w-md space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900/40 p-8">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
                <Layers className="h-6 w-6" />
              </div>
              <h2 className="text-lg font-semibold text-zinc-100">
                Bienvenido a IvanCampus
              </h2>
              <p className="text-xs leading-5 text-zinc-400">
                Crea una materia y una clase desde la barra lateral para
                ingestar PDFs/consignas del campus con Playwright, cargar tu
                resumen <code className="font-mono text-zinc-200">.md</code> de
                Gemini y sintetizarlo según tu matriz de prioridades.
              </p>
              <div className="flex flex-wrap justify-center gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowNewSubject(true);
                    setSidebarOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Nueva Materia
                </button>
                <button
                  type="button"
                  onClick={() => setPrioritiesModalOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                >
                  <FileText className="h-3.5 w-3.5" />
                  Ver priorities.md
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {sessionModalOpen ? (
        <CampusSessionModal
          open={sessionModalOpen}
          onClose={() => setSessionModalOpen(false)}
          session={session}
          onRefresh={refreshSidebarData}
        />
      ) : null}

      {prioritiesModalOpen ? (
        <PrioritiesModal
          open={prioritiesModalOpen}
          onClose={() => setPrioritiesModalOpen(false)}
        />
      ) : null}
    </div>
  );
}
