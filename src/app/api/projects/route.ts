import { db } from "@/db";
import { dubProjects } from "@/db/schema";
import { desc } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const projects = await db
      .select({
        id: dubProjects.id,
        fileName: dubProjects.fileName,
        language: dubProjects.language,
        duration: dubProjects.duration,
        segmentCount: dubProjects.segmentCount,
        musicPreset: dubProjects.musicPreset,
        status: dubProjects.status,
        createdAt: dubProjects.createdAt,
      })
      .from(dubProjects)
      .orderBy(desc(dubProjects.createdAt))
      .limit(20);
    return Response.json({ projects });
  } catch (error) {
    console.warn("Could not load sessions:", error);
    return Response.json({ projects: [] });
  }
}

export async function DELETE() {
  try {
    await db.delete(dubProjects);
    return Response.json({ ok: true });
  } catch (error) {
    console.warn("Could not clear sessions:", error);
    return Response.json({ error: "Could not clear session history." }, { status: 500 });
  }
}
