import {
  MAX_CHUNK_BYTES,
  cleanupStaleVideos,
  findStoredById,
  findStoredByKey,
  finalizeVideo,
  isValidVideoId,
  saveChunk,
} from "@/lib/video-store";
import { isUploadLike } from "@/lib/uploads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

async function cleanup() {
  cleanupStaleVideos().catch(() => undefined);
}

export async function POST(request: Request) {
  await cleanup();
  try {
    const form = await request.formData();
    const action = String(form.get("action") ?? "");

    if (action === "check") {
      const key = String(form.get("key") ?? "").slice(0, 300);
      const found = await findStoredByKey(key);
      return Response.json({ stored: Boolean(found), id: found?.id ?? null });
    }

    if (action === "chunk") {
      const id = String(form.get("id") ?? "");
      const index = Number(form.get("index"));
      const total = Number(form.get("total"));
      const chunk = form.get("chunk");
      if (!isValidVideoId(id) || !isUploadLike(chunk)) {
        return Response.json({ error: "Invalid chunk request." }, { status: 400 });
      }
      if (chunk.size > MAX_CHUNK_BYTES) {
        return Response.json({ error: "Chunk is larger than 32 MB." }, { status: 413 });
      }
      await saveChunk(id, index, total, Buffer.from(await chunk.arrayBuffer()));
      return Response.json({ ok: true, index });
    }

    if (action === "finalize") {
      const id = String(form.get("id") ?? "");
      const total = Number(form.get("total"));
      const name = String(form.get("name") ?? "video").slice(0, 180);
      const key = String(form.get("key") ?? "").slice(0, 300);
      if (!isValidVideoId(id)) return Response.json({ error: "Invalid video id." }, { status: 400 });
      const existing = await findStoredById(id);
      if (existing) return Response.json({ ok: true, id: existing.id, size: existing.size });
      const stored = await finalizeVideo(id, total, name, key);
      return Response.json({ ok: true, id: stored.id, size: stored.size });
    }

    return Response.json({ error: "Unknown action." }, { status: 400 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Video upload failed.";
    return Response.json({ error: message.slice(0, 400) }, { status: 500 });
  }
}
