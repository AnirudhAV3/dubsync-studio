import { readFile, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import os from "node:os";
import path from "node:path";

export const MAX_VIDEO_BYTES = 250 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
const ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const STALE_MS = 2 * 60 * 60 * 1000;

export function isValidVideoId(id: string): boolean {
  return ID_RE.test(id);
}

export function videoStoreRoot(): string {
  return path.join(os.tmpdir(), "dub-videos");
}

export function storedVideoPath(id: string): string {
  return path.join(videoStoreRoot(), `${id}.video`);
}

function metaPath(id: string): string {
  return path.join(videoStoreRoot(), `${id}.meta.json`);
}

function partsDir(id: string): string {
  return path.join(videoStoreRoot(), `${id}.parts`);
}

export interface StoredVideo {
  id: string;
  path: string;
  ext: string;
  size: number;
  key: string;
  name: string;
}

export async function findStoredById(id: string): Promise<StoredVideo | null> {
  if (!isValidVideoId(id)) return null;
  try {
    const videoPath = storedVideoPath(id);
    const info = await stat(videoPath);
    const raw = await readFile(metaPath(id), "utf8");
    const meta = JSON.parse(raw) as { key?: string; name?: string; ext?: string };
    return {
      id,
      path: videoPath,
      ext: meta.ext && /^\.[a-z0-9]+$/i.test(meta.ext) ? meta.ext : ".mp4",
      size: info.size,
      key: String(meta.key ?? ""),
      name: String(meta.name ?? "video"),
    };
  } catch {
    return null;
  }
}

export async function findStoredByKey(key: string): Promise<StoredVideo | null> {
  if (!key || key.length > 300) return null;
  let entries: string[] = [];
  try {
    entries = await readdir(videoStoreRoot());
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".meta.json")) continue;
    const id = entry.replace(".meta.json", "");
    if (!isValidVideoId(id)) continue;
    try {
      const meta = JSON.parse(await readFile(metaPath(id), "utf8")) as { key?: string };
      if (meta.key === key) return await findStoredById(id);
    } catch {
      // Ignore unreadable metadata.
    }
  }
  return null;
}

export async function saveChunk(id: string, index: number, total: number, bytes: Buffer): Promise<void> {
  if (!isValidVideoId(id) || !Number.isInteger(index) || index < 0 || !Number.isInteger(total) || total <= 0 || total > 10_000) {
    throw new Error("Invalid chunk request.");
  }
  if (index >= total) throw new Error("Chunk index is out of range.");
  if (bytes.length > MAX_CHUNK_BYTES) throw new Error("Chunk is larger than 32 MB.");
  const dir = partsDir(id);
  await mkdir(dir, { recursive: true });
  // writeFile keeps chunk retries idempotent.
  await writeFile(path.join(dir, `part-${String(index).padStart(5, "0")}`), bytes);
}

export async function finalizeVideo(id: string, total: number, fileName: string, key: string): Promise<StoredVideo> {
  if (!isValidVideoId(id) || !Number.isInteger(total) || total <= 0 || total > 10_000) {
    throw new Error("Invalid finalize request.");
  }
  const dir = partsDir(id);
  const destination = storedVideoPath(id);
  await mkdir(videoStoreRoot(), { recursive: true });
  const temp = `${destination}.tmp`;
  await rm(temp, { force: true });
  for (let index = 0; index < total; index += 1) {
    const part = path.join(dir, `part-${String(index).padStart(5, "0")}`);
    const partInfo = await stat(part).catch(() => null);
    if (!partInfo) throw new Error(`Missing chunk ${index + 1} of ${total}. Please upload the video again.`);
    await pipeline(createReadStream(part), createWriteStream(temp, { flags: index === 0 ? "w" : "a" }));
  }
  const info = await stat(temp);
  if (info.size > MAX_VIDEO_BYTES) {
    await rm(temp, { force: true });
    throw new Error("Video exceeds the 250 MB limit.");
  }
  const ext = path.extname(fileName || "").toLowerCase() || ".mp4";
  await writeFile(metaPath(id), JSON.stringify({ id, key, name: fileName.slice(0, 180), ext }), "utf8");
  const { rename } = await import("node:fs/promises");
  await rename(temp, destination);
  await rm(dir, { recursive: true, force: true });
  return { id, path: destination, ext, size: info.size, key, name: fileName.slice(0, 180) };
}

/** Remove videos that were not rendered within two hours. */
export async function cleanupStaleVideos(): Promise<void> {
  let entries: string[] = [];
  try {
    entries = await readdir(videoStoreRoot());
  } catch {
    return;
  }
  const now = Date.now();
  await Promise.all(
    entries.map(async (entry) => {
      try {
        const info = await stat(path.join(videoStoreRoot(), entry));
        if (now - info.mtimeMs > STALE_MS) {
          await rm(path.join(videoStoreRoot(), entry), { recursive: true, force: true });
        }
      } catch {
        // Entry disappeared concurrently.
      }
    }),
  );
}
