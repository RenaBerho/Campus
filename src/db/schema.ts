import { sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const subjects = sqliteTable("subjects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  code: text("code"),
  campusUrl: text("campus_url"),
  description: text("description"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
});

export const classes = sqliteTable("classes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  subjectId: integer("subject_id")
    .notNull()
    .references(() => subjects.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  classNumber: integer("class_number"),
  campusUrl: text("campus_url"),
  rawGeminiMd: text("raw_gemini_md"),
  synthesizedMd: text("synthesized_md"),
  synthesisProvider: text("synthesis_provider"), // "groq" | "gemini"
  synthesisModel: text("synthesis_model"),
  status: text("status").notNull().default("draft"), // "draft" | "ingested" | "synthesized" | "error"
  lastError: text("last_error"),
  synthesizedAt: integer("synthesized_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
});

export const campusMaterials = sqliteTable("campus_materials", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  classId: integer("class_id")
    .notNull()
    .references(() => classes.id, { onDelete: "cascade" }),
  type: text("type").notNull(), // "pdf" | "assignment" | "notice" | "link" | "page_text"
  title: text("title").notNull(),
  sourceUrl: text("source_url"),
  localFilePath: text("local_file_path"),
  extractedText: text("extracted_text"),
  metadataJson: text("metadata_json"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
});

export const synthesisLogs = sqliteTable("synthesis_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  classId: integer("class_id")
    .notNull()
    .references(() => classes.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(), // "groq" | "gemini"
  model: text("model").notNull(),
  status: text("status").notNull(), // "success" | "rate_limited" | "error"
  promptTokens: integer("prompt_tokens"),
  completionTokens: integer("completion_tokens"),
  durationMs: integer("duration_ms"),
  errorMessage: text("error_message"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
});

export type Subject = typeof subjects.$inferSelect;
export type NewSubject = typeof subjects.$inferInsert;

export type ClassSession = typeof classes.$inferSelect;
export type NewClassSession = typeof classes.$inferInsert;

export type CampusMaterial = typeof campusMaterials.$inferSelect;
export type NewCampusMaterial = typeof campusMaterials.$inferInsert;

export type SynthesisLog = typeof synthesisLogs.$inferSelect;
export type NewSynthesisLog = typeof synthesisLogs.$inferInsert;
