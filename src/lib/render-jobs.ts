import { rm } from "node:fs/promises";

export type JobState = "queued" | "working" | "done" | "error";

export interface RenderJob {
  id: string;
  state: JobState;
  percent: number;
  detail: string;
  createdAt: number;
  updatedAt: number;
  outputPath?: string;
  fileName?: string;
  size?: number;
  error?: string;
  workDir?: string;
  meta?: Record<string, string>;
}

// Kept on globalThis so every part of the server (App Router routes and the
// plain Node download endpoint are bundled separately) sees the same jobs.
const globalStore = globalThis as typeof globalThis & { __dubRenderJobs?: Map<string, RenderJob> };
const jobs: Map<string, RenderJob> = (globalStore.__dubRenderJobs ??= new Map<string, RenderJob>());
/** Finished videos stay downloadable for this long. */
const MAX_AGE_MS = 3 * 60 * 60 * 1000;
/** Keep enough finished videos on disk for multi-video + dual-language batches. */
const KEEP_FINISHED = 40;
/** Cap total disk used by retained finished videos at ~8 GB. */
const MAX_FINISHED_BYTES = 8 * 1024 * 1024 * 1024;
const MIN_KEEP_FINISHED = 6;

export function createJob(id: string, workDir: string): RenderJob {
  cleanupJobs().catch(() => undefined);
  const now = Date.now();
  const job: RenderJob = { id, state: "queued", percent: 2, detail: "Queued", createdAt: now, updatedAt: now, workDir };
  jobs.set(id, job);
  return job;
}

export function getJob(id: string): RenderJob | undefined {
  return jobs.get(id);
}

export function updateJob(id: string, patch: Partial<RenderJob>): void {
  const job = jobs.get(id);
  if (!job) return;
  const previousPercent = job.percent;
  Object.assign(job, patch);
  // Progress never moves backwards.
  if (typeof patch.percent === "number") job.percent = Math.max(previousPercent, Math.min(99, patch.percent));
  job.updatedAt = Date.now();
}

export function finishJob(id: string, data: { outputPath: string; fileName: string; size: number; meta?: Record<string, string> }): void {
  const job = jobs.get(id);
  if (!job) return;
  job.state = "done";
  job.percent = 100;
  job.detail = "Ready";
  job.outputPath = data.outputPath;
  job.fileName = data.fileName;
  job.size = data.size;
  job.meta = data.meta;
  job.updatedAt = Date.now();
  cleanupJobs().catch(() => undefined);
}

export function failJob(id: string, message: string): void {
  const job = jobs.get(id);
  if (!job) return;
  job.state = "error";
  job.detail = "Failed";
  job.error = message;
  job.updatedAt = Date.now();
  if (job.workDir) rm(job.workDir, { recursive: true, force: true }).catch(() => undefined);
}

async function removeJob(job: RenderJob): Promise<void> {
  jobs.delete(job.id);
  if (job.workDir) await rm(job.workDir, { recursive: true, force: true }).catch(() => undefined);
}

export async function cleanupJobs(): Promise<void> {
  const now = Date.now();
  const finished = [...jobs.values()]
    .filter((job) => job.state === "done" || job.state === "error")
    .sort((a, b) => b.updatedAt - a.updatedAt);
  let retainedDone = 0;
  let retainedBytes = 0;
  for (const job of finished) {
    const expired = now - job.updatedAt > MAX_AGE_MS;
    if (job.state !== "done") {
      if (expired) await removeJob(job);
      continue;
    }
    const nextBytes = retainedBytes + (job.size ?? 0);
    const overCount = retainedDone >= KEEP_FINISHED;
    const overBytes = retainedDone >= MIN_KEEP_FINISHED && nextBytes > MAX_FINISHED_BYTES;
    if (expired || overCount || overBytes) {
      await removeJob(job);
      continue;
    }
    retainedDone += 1;
    retainedBytes = nextBytes;
  }
}
