"use server";
import { revalidatePath } from "next/cache";
import { requireCtx } from "@/lib/auth";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/ratelimit";
import { audit } from "@/lib/audit";
import { writeVideoPrompt } from "@/lib/ai";
import { advanceVideoJobs, startVideo, type Aspect } from "@/lib/video";
import { safe } from "./common";
import type { Asset } from "@/components/media";

async function videoCtx() {
  const ctx = await requireCtx(); ctx.assert("ai.use"); ctx.assert("media.manage");
  return ctx;
}

const recent = (workspaceId: string) => db.videoGeneration.findMany({
  where: { workspaceId, OR: [{ status: { not: "succeeded" } }, { finishedAt: { gt: new Date(Date.now() - 24 * 3600_000) } }] },
  orderBy: { createdAt: "desc" }, take: 12,
  select: { id: true, prompt: true, aspectRatio: true, durationSec: true, status: true, error: true, assetId: true, createdAt: true, provider: true },
});
export type VideoJob = Awaited<ReturnType<typeof recent>>[number];

/** Recent renders plus the media assets the finished ones produced, so the library can show them straight away. */
async function snapshot(workspaceId: string) {
  const jobs = await recent(workspaceId);
  const ids = jobs.flatMap((j) => (j.assetId ? [j.assetId] : []));
  const assets = ids.length ? await db.mediaAsset.findMany({ where: { id: { in: ids }, workspaceId } }) : [];
  return JSON.parse(JSON.stringify({ jobs, assets })) as { jobs: VideoJob[]; assets: Asset[] };
}

export async function generateVideo(i: { prompt: string; aspectRatio: Aspect; durationSec: number; folderId?: string | null }) {
  return safe(async () => {
    const ctx = await videoCtx();
    if (process.env.VERCEL && !process.env.S3_BUCKET) throw new Error("Video generation needs cloud storage (S3/R2) on this host to save the finished file.");
    if (!(await rateLimit(`video:${ctx.user.id}`, 10, 3600)).ok) throw new Error("You've started a lot of videos this hour. Try again later.");
    const job = await startVideo({ workspaceId: ctx.workspace.id, organizationId: ctx.workspace.organizationId, userId: ctx.user.id, ...i });
    await audit(ctx, "media.video_generate", { targetType: "video", targetId: job.id, detail: { provider: job.provider, model: job.model, seconds: job.durationSec } });
    return snapshot(ctx.workspace.id);
  });
}

export async function improveVideoPrompt(i: { idea: string; aspectRatio: Aspect; durationSec: number }) {
  return safe(async () => {
    const ctx = await videoCtx();
    if (!(await rateLimit(`ai:${ctx.user.id}`, 40, 60)).ok) throw new Error("You're sending AI requests too quickly. Wait a moment.");
    if (i.idea.trim().length < 3) throw new Error("Write a few words about the video first.");
    return writeVideoPrompt({ workspaceId: ctx.workspace.id, userId: ctx.user.id, idea: i.idea.slice(0, 2000), aspectRatio: i.aspectRatio, durationSec: i.durationSec });
  });
}

/** Advances this workspace's renders (so they finish even without a frequent cron) and returns the recent list. */
export async function refreshVideos() {
  return safe(async () => {
    const ctx = await requireCtx();
    const finished = await advanceVideoJobs({ workspaceId: ctx.workspace.id, limit: 3 });
    if (finished) revalidatePath("/media");
    return snapshot(ctx.workspace.id);
  });
}

export async function dismissVideo(id: string) {
  return safe(async () => {
    const ctx = await videoCtx();
    await db.videoGeneration.deleteMany({ where: { id, workspaceId: ctx.workspace.id, status: { in: ["failed", "succeeded"] } } });
    return snapshot(ctx.workspace.id);
  });
}

export async function listVideos() {
  const ctx = await requireCtx();
  return snapshot(ctx.workspace.id);
}
