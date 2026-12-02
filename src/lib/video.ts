/**
 * AI video generation. Video models run asynchronously: we start a render, then check it until it finishes,
 * download the file into our own storage and record it as a MediaAsset so it can be published like any upload.
 *
 * Two providers are supported, chosen with VIDEO_PROVIDER (or whichever key is set):
 *  - "veo":  Google Veo through the Gemini API (GEMINI_API_KEY)
 *  - "sora": OpenAI Sora through the Videos API (OPENAI_API_KEY)
 * The worker (jobs.ts) and the Media page both call `advanceVideoJobs`, so renders finish even on hosts
 * where the cron only runs rarely.
 */
import { db } from "./db";
import { enforceLimit, incrementUsage } from "./billing";
import { putObject, deleteObject } from "./storage";
import { randomToken, sha256 } from "./crypto";
import { recordAsset } from "./mediaIngest";
import { notifyUsers } from "./notify";

export type Aspect = "16:9" | "9:16";
export type ProviderId = "veo" | "sora";

interface Started { externalId: string }
type Checked = { state: "running" } | { state: "failed"; error: string } | { state: "done"; download: () => Promise<Buffer> };

interface Provider {
  id: ProviderId;
  name: string;
  model: string;
  durations: number[];
  start(o: { prompt: string; aspectRatio: Aspect; durationSec: number }): Promise<Started>;
  check(externalId: string): Promise<Checked>;
}

export class VideoUnavailableError extends Error {
  constructor() { super("Video generation isn't configured. Set GEMINI_API_KEY (Google Veo) or OPENAI_API_KEY (OpenAI Sora) on the server."); }
}

/** Errors the provider returned about the request itself (bad prompt, policy, quota). Shown to the user as-is. */
export class VideoProviderError extends Error {}

async function json(res: Response, who: string) {
  const text = await res.text();
  let body: any = {};
  try { body = text ? JSON.parse(text) : {}; } catch { /* non-JSON error page */ }
  if (!res.ok) {
    const msg = body?.error?.message ?? body?.message ?? text.slice(0, 200) ?? res.statusText;
    if (res.status === 401 || res.status === 403) throw new VideoProviderError(`${who} rejected the API key (HTTP ${res.status}). Check the server configuration.`);
    if (res.status === 429) throw new VideoProviderError(`${who} is rate limiting or out of quota. Try again in a few minutes.`);
    throw new VideoProviderError(`${who}: ${msg}`);
  }
  return body;
}

async function bytes(res: Response, who: string) {
  if (!res.ok) throw new VideoProviderError(`${who} couldn't send the finished video (HTTP ${res.status}).`);
  return Buffer.from(await res.arrayBuffer());
}

// ───────── Google Veo (Gemini API) ─────────

const GEMINI = "https://generativelanguage.googleapis.com/v1beta";
function veo(key: string, model: string): Provider {
  const h = { "x-goog-api-key": key, "Content-Type": "application/json" };
  return {
    id: "veo", name: "Google Veo", model,
    // Veo 3.1 accepts 4, 6 or 8 seconds; earlier Veo 3 models render 8 seconds only.
    durations: /3\.1|3-1/.test(model) ? [4, 6, 8] : [8],
    async start({ prompt, aspectRatio, durationSec }) {
      const body = await json(await fetch(`${GEMINI}/models/${model}:predictLongRunning`, {
        method: "POST", headers: h,
        body: JSON.stringify({ instances: [{ prompt }], parameters: { aspectRatio, durationSeconds: durationSec } }),
      }), "Google Veo");
      if (!body.name) throw new VideoProviderError("Google Veo didn't start the render.");
      return { externalId: body.name };
    },
    async check(name) {
      const op = await json(await fetch(`${GEMINI}/${name}`, { headers: h }), "Google Veo");
      if (!op.done) return { state: "running" };
      if (op.error) return { state: "failed", error: op.error.message ?? "The render failed." };
      const r = op.response?.generateVideoResponse;
      const uri = r?.generatedSamples?.[0]?.video?.uri;
      if (!uri) {
        const why = r?.raiMediaFilteredReasons?.[0];
        return { state: "failed", error: why ? `Google's safety filter blocked this video: ${why}` : "Google Veo finished without a video. Try a different prompt." };
      }
      return { state: "done", download: async () => bytes(await fetch(uri, { headers: { "x-goog-api-key": key }, redirect: "follow" }), "Google Veo") };
    },
  };
}

// ───────── OpenAI Sora (Videos API) ─────────

const OPENAI = "https://api.openai.com/v1";
function sora(key: string, model: string): Provider {
  const h = { Authorization: `Bearer ${key}` };
  return {
    id: "sora", name: "OpenAI Sora", model,
    durations: [4, 8, 12],
    async start({ prompt, aspectRatio, durationSec }) {
      const body = await json(await fetch(`${OPENAI}/videos`, {
        method: "POST", headers: { ...h, "Content-Type": "application/json" },
        body: JSON.stringify({ model, prompt, seconds: String(durationSec), size: aspectRatio === "9:16" ? "720x1280" : "1280x720" }),
      }), "OpenAI Sora");
      if (!body.id) throw new VideoProviderError("OpenAI Sora didn't start the render.");
      return { externalId: body.id };
    },
    async check(id) {
      const v = await json(await fetch(`${OPENAI}/videos/${encodeURIComponent(id)}`, { headers: h }), "OpenAI Sora");
      if (v.status === "failed") return { state: "failed", error: v.error?.message ?? "The render failed." };
      if (v.status !== "completed") return { state: "running" };
      return { state: "done", download: async () => bytes(await fetch(`${OPENAI}/videos/${encodeURIComponent(id)}/content`, { headers: h }), "OpenAI Sora") };
    },
  };
}

// ───────── Selection ─────────

/** `id` picks a specific provider (to check a render it started); otherwise VIDEO_PROVIDER, else whichever key is set. */
export function videoProvider(id?: string): Provider | null {
  const want = (id ?? process.env.VIDEO_PROVIDER ?? "").toLowerCase();
  const g = process.env.GEMINI_API_KEY, o = process.env.OPENAI_API_KEY;
  const pick: ProviderId | null = want === "veo" && g ? "veo" : want === "sora" && o ? "sora" : !want ? (g ? "veo" : o ? "sora" : null) : null;
  if (pick === "veo") return veo(g!, process.env.VIDEO_MODEL || "veo-3.0-generate-001");
  if (pick === "sora") return sora(o!, process.env.VIDEO_MODEL || "sora-2");
  return null;
}

/** What the UI needs to know: whether it works, with which provider, and the lengths it can render. */
export function videoConfig() {
  const p = videoProvider();
  return p ? { configured: true as const, provider: p.name, model: p.model, durations: p.durations } : { configured: false as const };
}

export const MAX_PROMPT = 2000;
const MAX_RUNNING_PER_WORKSPACE = 3;
const GIVE_UP_AFTER_MS = 30 * 60_000;

// ───────── Lifecycle ─────────

export async function startVideo(o: { workspaceId: string; organizationId: string; userId: string; prompt: string; aspectRatio: Aspect; durationSec: number; folderId?: string | null; campaignId?: string | null }) {
  const p = videoProvider();
  if (!p) throw new VideoUnavailableError();
  const prompt = o.prompt.trim();
  if (prompt.length < 10) throw new Error("Describe the video in a little more detail (at least 10 characters).");
  if (prompt.length > MAX_PROMPT) throw new Error(`Keep the description under ${MAX_PROMPT} characters.`);
  if (o.aspectRatio !== "16:9" && o.aspectRatio !== "9:16") throw new Error("Choose landscape (16:9) or vertical (9:16).");
  if (!p.durations.includes(o.durationSec)) throw new Error(`${p.name} can render ${p.durations.join(", ")} second videos.`);
  if (o.folderId) await db.mediaFolder.findFirstOrThrow({ where: { id: o.folderId, workspaceId: o.workspaceId } });
  if (o.campaignId) await db.campaign.findFirstOrThrow({ where: { id: o.campaignId, workspaceId: o.workspaceId } });
  const running = await db.videoGeneration.count({ where: { workspaceId: o.workspaceId, status: { in: ["queued", "running", "saving"] } } });
  if (running >= MAX_RUNNING_PER_WORKSPACE) throw new Error(`${running} videos are already rendering. Wait for one to finish.`);
  await enforceLimit(o.organizationId, "videosPerMonth");
  await enforceLimit(o.organizationId, "storageMb", 50);

  const job = await db.videoGeneration.create({ data: { workspaceId: o.workspaceId, userId: o.userId, provider: p.id, model: p.model, prompt,
    aspectRatio: o.aspectRatio, durationSec: o.durationSec, folderId: o.folderId || null, campaignId: o.campaignId || null } });
  try {
    const { externalId } = await p.start({ prompt, aspectRatio: o.aspectRatio, durationSec: o.durationSec });
    // Count it only once the provider accepted it: a rejected prompt shouldn't use up the month's allowance.
    await incrementUsage(o.organizationId, "video_generations");
    return db.videoGeneration.update({ where: { id: job.id }, data: { status: "running", externalId, checkedAt: new Date() } });
  } catch (e) {
    await db.videoGeneration.update({ where: { id: job.id }, data: { status: "failed", error: (e as Error).message.slice(0, 500), finishedAt: new Date() } });
    throw e;
  }
}

async function fail(id: string, workspaceId: string, userId: string, error: string) {
  await db.videoGeneration.update({ where: { id }, data: { status: "failed", error: error.slice(0, 500), finishedAt: new Date() } });
  await notifyUsers(workspaceId, [userId], { type: "video", title: "Video couldn't be generated", body: error.slice(0, 140), href: "/media" }).catch(() => {});
}

/**
 * Checks running renders and saves finished ones. Safe to call from many places at once: each job is claimed
 * with a conditional update (checkedAt for checks, the running→saving transition for downloads).
 */
export async function advanceVideoJobs(o: { workspaceId?: string; limit?: number; minIntervalMs?: number } = {}) {
  const interval = o.minIntervalMs ?? 8_000;
  // A worker that died mid-download leaves a job in "saving"; hand it back after 10 minutes.
  await db.videoGeneration.updateMany({ where: { status: "saving", checkedAt: { lt: new Date(Date.now() - 10 * 60_000) } }, data: { status: "running" } });
  const due = await db.videoGeneration.findMany({
    where: { status: "running", ...(o.workspaceId ? { workspaceId: o.workspaceId } : {}), OR: [{ checkedAt: null }, { checkedAt: { lt: new Date(Date.now() - interval) } }] },
    orderBy: { checkedAt: "asc" }, take: o.limit ?? 10,
  });
  let finished = 0;
  for (const j of due) {
    const claimed = await db.videoGeneration.updateMany({ where: { id: j.id, status: "running", checkedAt: j.checkedAt }, data: { checkedAt: new Date() } });
    if (!claimed.count) continue;
    if (Date.now() - j.createdAt.getTime() > GIVE_UP_AFTER_MS) { await fail(j.id, j.workspaceId, j.userId, "The render took longer than 30 minutes and was stopped. Try again."); continue; }
    const p = videoProvider(j.provider);
    if (!p || !j.externalId) { await fail(j.id, j.workspaceId, j.userId, "The video provider used for this render is no longer configured."); continue; }
    let r: Checked;
    try { r = await p.check(j.externalId); } catch (e) {
      // Transient (network, 5xx): leave it running and try again next pass. Request errors are final.
      if (e instanceof VideoProviderError && !/rate limiting/.test(e.message)) await fail(j.id, j.workspaceId, j.userId, e.message);
      continue;
    }
    if (r.state === "running") continue;
    if (r.state === "failed") { await fail(j.id, j.workspaceId, j.userId, r.error); continue; }
    if (!(await db.videoGeneration.updateMany({ where: { id: j.id, status: "running" }, data: { status: "saving", checkedAt: new Date() } })).count) continue;
    if (await saveVideo(j, r.download)) finished++;
  }
  return finished;
}

async function saveVideo(j: { id: string; workspaceId: string; userId: string; prompt: string; provider: string; folderId: string | null; campaignId: string | null }, download: () => Promise<Buffer>) {
  let key = "";
  try {
    const buf = await download();
    key = `${j.workspaceId}/${new Date().toISOString().slice(0, 7)}/${randomToken(12)}.mp4`;
    await putObject(key, buf, "video/mp4");
    const user = await db.user.findUnique({ where: { id: j.userId }, select: { name: true } });
    const slug = j.prompt.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "video";
    const r = await recordAsset({ user: { id: j.userId, name: user?.name ?? "AI video" }, workspace: { id: j.workspaceId } }, {
      key, filename: `ai-${slug}.mp4`, size: buf.length, head: buf.subarray(0, 4 * 1024 * 1024), tail: buf.subarray(Math.max(0, buf.length - 4 * 1024 * 1024)),
      sha256: sha256(buf), folderId: j.folderId, campaignId: j.campaignId, tags: ["ai-generated", j.provider] });
    if ("error" in r) throw new Error("The provider returned a file that isn't a video.");
    await db.mediaAsset.update({ where: { id: r.asset.id }, data: { altText: j.prompt.slice(0, 1000) } });
    await db.videoGeneration.update({ where: { id: j.id }, data: { status: "succeeded", assetId: r.asset.id, finishedAt: new Date() } });
    await notifyUsers(j.workspaceId, [j.userId], { type: "video", title: "Your AI video is ready", body: j.prompt.slice(0, 120), href: "/media" }).catch(() => {});
    return true;
  } catch (e) {
    if (key) await deleteObject(key).catch(() => {});
    await fail(j.id, j.workspaceId, j.userId, (e as Error).message);
    return false;
  }
}
