import type { LlmModelOption, LlmProviderId } from "@/lib/llm/types";

export interface HealthResponse {
  ok: boolean;
  database: string;
  env: {
    hasGroqKey: boolean;
    hasGeminiKey: boolean;
    campusBaseUrl: string;
  };
  models: LlmModelOption[];
}

export interface SubjectListItem {
  id: number;
  name: string;
  code: string | null;
  campusUrl: string | null;
  description: string | null;
  createdAt: string;
  updatedAt: string;
  classCount: number;
}

export interface ClassListItem {
  id: number;
  subjectId: number;
  subjectName: string;
  title: string;
  classNumber: number | null;
  campusUrl: string | null;
  synthesisProvider: LlmProviderId | null;
  synthesisModel: string | null;
  status: "draft" | "ingested" | "synthesized" | "error";
  lastError: string | null;
  synthesizedAt: string | null;
  createdAt: string;
  updatedAt: string;
  hasRawGeminiMd: boolean;
  hasSynthesizedMd: boolean;
  materialCount: number;
}

export interface CampusMaterialItem {
  id: number;
  classId: number;
  type: "pdf" | "assignment" | "notice" | "link" | "page_text";
  title: string;
  sourceUrl: string | null;
  localFilePath: string | null;
  extractedText: string | null;
  metadataJson: string | null;
  createdAt: string;
}

export interface SynthesisLogItem {
  id: number;
  classId: number;
  provider: LlmProviderId;
  model: string;
  status: "success" | "rate_limited" | "error";
  promptTokens: number | null;
  completionTokens: number | null;
  durationMs: number | null;
  errorMessage: string | null;
  createdAt: string;
}

export interface ClassDetailResponse {
  class: {
    id: number;
    subjectId: number;
    title: string;
    classNumber: number | null;
    campusUrl: string | null;
    rawGeminiMd: string | null;
    synthesizedMd: string | null;
    synthesisProvider: LlmProviderId | null;
    synthesisModel: string | null;
    status: "draft" | "ingested" | "synthesized" | "error";
    lastError: string | null;
    synthesizedAt: string | null;
    createdAt: string;
    updatedAt: string;
  };
  subject: {
    id: number;
    name: string;
    code: string | null;
    campusUrl: string | null;
    description: string | null;
  } | null;
  materials: CampusMaterialItem[];
  logs: SynthesisLogItem[];
}

export interface CampusSessionStatus {
  hasSessionFile: boolean;
  updatedAt: string | null;
  cookieCount: number;
  originCount: number;
  authBrowserOpen: boolean;
  campusBaseUrl: string;
}
