import {
  integer,
  jsonb,
  pgTable,
  real,
  serial,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/pg-core";

export type StoredDubSegment = {
  start: number;
  end: number;
  english: string;
  translated: string;
  windowStart: number;
  windowEnd: number;
  fit: number;
};

export const dubProjects = pgTable("dub_projects", {
  id: serial("id").primaryKey(),
  fileName: text("file_name").notNull(),
  language: varchar("language", { length: 8 }).notNull(),
  duration: real("duration").notNull(),
  segmentCount: integer("segment_count").notNull().default(0),
  sourceMode: varchar("source_mode", { length: 24 }).notNull().default("browser"),
  engine: varchar("engine", { length: 24 }).notNull().default("keyless"),
  musicPreset: text("music_preset").notNull().default("none"),
  musicVolume: real("music_volume").notNull().default(0),
  voiceVolume: real("voice_volume").notNull().default(1),
  ducking: integer("ducking").notNull().default(0),
  transcriptPreview: text("transcript_preview").notNull().default(""),
  segments: jsonb("segments").$type<StoredDubSegment[]>().notNull(),
  status: varchar("status", { length: 24 }).notNull().default("rendered"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type DubProject = typeof dubProjects.$inferSelect;

/** Server-side only configuration (API keys for real neural voices). */
export const appSettings = pgTable("app_settings", {
  key: varchar("key", { length: 64 }).primaryKey(),
  value: text("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
export type NewDubProject = typeof dubProjects.$inferInsert;
