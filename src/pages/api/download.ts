import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { NextApiRequest, NextApiResponse } from "next";
import { getJob } from "@/lib/render-jobs";

export const config = { api: { responseLimit: false, bodyParser: false } };

/**
 * Sends the finished video straight from disk.
 *
 * This is a plain Node endpoint (not an App Router route) because it must
 * send an exact Content-Length and honour Range requests:
 *  - Content-Length lets a normal browser download show real progress.
 *  - Range support lets the video player start instantly and seek, instead of
 *    waiting for the whole file.
 */
export default async function handler(request: NextApiRequest, response: NextApiResponse) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.setHeader("Allow", "GET, HEAD");
    response.status(405).json({ error: "Method not allowed." });
    return;
  }

  const jobId = Array.isArray(request.query.job) ? request.query.job[0] : request.query.job;
  const job = getJob(String(jobId ?? ""));
  if (!job || job.state !== "done" || !job.outputPath) {
    response.status(404).json({ error: "That video is no longer available. Please generate it again." });
    return;
  }
  const info = await stat(job.outputPath).catch(() => null);
  if (!info) {
    response.status(410).json({ error: "The rendered file expired. Please generate it again." });
    return;
  }

  const size = info.size;
  const asDownload = request.query.download === "1";
  const fileName = (job.fileName ?? "dubbed.mp4").replace(/[^a-zA-Z0-9._-]/g, "_");
  response.setHeader("Content-Type", "video/mp4");
  response.setHeader("Accept-Ranges", "bytes");
  response.setHeader("Cache-Control", "private, max-age=3600");
  response.setHeader("Content-Disposition", `${asDownload ? "attachment" : "inline"}; filename="${fileName}"`);

  let start = 0;
  let end = size - 1;
  const range = typeof request.headers.range === "string" ? /^bytes=(\d*)-(\d*)$/.exec(request.headers.range.trim()) : null;
  if (range && (range[1] || range[2])) {
    if (range[1] === "") {
      // Suffix range: the last N bytes.
      start = Math.max(0, size - Number(range[2]));
    } else {
      start = Number(range[1]);
      if (range[2]) end = Math.min(size - 1, Number(range[2]));
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
      response.setHeader("Content-Range", `bytes */${size}`);
      response.status(416).end();
      return;
    }
    response.statusCode = 206;
    response.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
  } else {
    response.statusCode = 200;
  }
  response.setHeader("Content-Length", String(end - start + 1));

  if (request.method === "HEAD") {
    response.end();
    return;
  }

  await new Promise<void>((resolve) => {
    const stream = createReadStream(job.outputPath as string, { start, end });
    const finish = () => {
      stream.destroy();
      resolve();
    };
    stream.on("error", () => {
      if (!response.headersSent) response.statusCode = 500;
      response.end();
      finish();
    });
    response.on("close", finish);
    response.on("finish", finish);
    stream.pipe(response);
  });
}
