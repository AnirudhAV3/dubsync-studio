import { translateSegments } from "@/lib/ai-services";
import type { LanguageCode } from "@/lib/studio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { texts?: unknown; language?: string };
    const language = body.language === "hi" || body.language === "te" ? (body.language as LanguageCode) : null;
    if (!language || !Array.isArray(body.texts)) {
      return Response.json({ error: "Provide transcript lines and Telugu or Hindi." }, { status: 400 });
    }
    const texts = body.texts.slice(0, 120).map((line) => String(line).slice(0, 1200).trim());
    if (!texts.length || !texts.some(Boolean)) {
      return Response.json({ error: "There are no transcript lines to translate." }, { status: 400 });
    }
    // Optional per-line time budgets let the translator keep dubbing concise.
    const rawBudgets = Array.isArray((body as { budgets?: unknown }).budgets) ? (body as { budgets: unknown[] }).budgets : [];
    const budgets = texts.map((_, index) => {
      const value = Number(rawBudgets[index]);
      return Number.isFinite(value) && value > 0 ? Math.min(120, value) : undefined;
    });
    const result = await translateSegments(texts, language, budgets);
    return Response.json({ ...result, budgets });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Translation failed.";
    return Response.json({ error: message.slice(0, 400) }, { status: 500 });
  }
}
