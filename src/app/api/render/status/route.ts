import { cleanupJobs, getJob } from "@/lib/render-jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  cleanupJobs().catch(() => undefined);
  const id = new URL(request.url).searchParams.get("job") ?? "";
  const job = getJob(id);
  if (!job) return Response.json({ error: "This render job has expired. Please generate again." }, { status: 404 });
  return Response.json({
    id: job.id,
    state: job.state,
    percent: job.percent,
    detail: job.detail,
    error: job.error ?? null,
    size: job.size ?? null,
    fileName: job.fileName ?? null,
    meta: job.meta ?? {},
    // Seconds since the job last reported progress; lets the page tell a slow
    // step apart from a stalled one.
    idleSeconds: Math.round((Date.now() - job.updatedAt) / 1000),
  });
}
