import { writeFile } from "node:fs/promises";
import path from "node:path";

export type UploadLike = {
  name?: string;
  size?: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
};

export function isUploadLike(value: FormDataEntryValue | null): value is File {
  return Boolean(value && typeof value !== "string" && typeof (value as UploadLike).arrayBuffer === "function");
}

export function safeExtension(name: string, allowed: string[], fallback: string): string {
  const ext = path.extname(name || "").toLowerCase();
  return allowed.includes(ext) ? ext : fallback;
}

export async function saveUpload(file: UploadLike, destination: string): Promise<number> {
  const bytes = Buffer.from(await file.arrayBuffer());
  await writeFile(destination, bytes);
  return bytes.length;
}

export function cleanFileName(name: string): string {
  return (name || "video")
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-zA-Z0-9-_ ]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 60) || "video";
}
