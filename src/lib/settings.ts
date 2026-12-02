import { db } from "@/db";
import { appSettings } from "@/db/schema";
import { eq } from "drizzle-orm";

/**
 * Keys can come from the environment (platform secrets) OR be saved in the app
 * by the user. They are only ever read on the server; the browser never sees
 * them. Environment wins so platform-managed secrets stay authoritative.
 */
const ENV_MAP: Record<string, string> = {
  openai: "OPENAI_API_KEY",
  elevenlabs: "ELEVENLABS_API_KEY",
  google: "GOOGLE_TTS_API_KEY",
  audd: "AUDD_API_KEY",
};

const cache = new Map<string, { value: string | null; at: number }>();
const TTL_MS = 15_000;

export async function getSecret(name: keyof typeof ENV_MAP | string): Promise<string | undefined> {
  const envName = ENV_MAP[name] ?? name.toUpperCase();
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv) return fromEnv;

  const cached = cache.get(name);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value ?? undefined;

  try {
    const rows = await db.select().from(appSettings).where(eq(appSettings.key, name)).limit(1);
    const value = rows[0]?.value?.trim() || null;
    cache.set(name, { value, at: Date.now() });
    return value ?? undefined;
  } catch {
    cache.set(name, { value: null, at: Date.now() });
    return undefined;
  }
}

export async function setSecret(name: string, value: string): Promise<void> {
  const clean = value.trim();
  if (!clean) {
    await db.delete(appSettings).where(eq(appSettings.key, name));
  } else {
    await db
      .insert(appSettings)
      .values({ key: name, value: clean })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: clean, updatedAt: new Date() } });
  }
  cache.delete(name);
}

export function maskSecret(value: string): string {
  if (value.length <= 8) return "••••";
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}
