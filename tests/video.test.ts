import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { deleteObject } from "@/lib/storage";
import { advanceVideoJobs, startVideo, videoConfig, videoProvider } from "@/lib/video";
import { PlanLimitError } from "@/lib/plans";

// Smallest buffer our MP4 sniffer accepts: a size field followed by an "ftyp" box.
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(64)]);
let orgId = "", wsId = "", userId = "";

type Call = { url: string; init?: RequestInit };
function mockProvider(sequence: ((c: Call) => Response)[]) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const c = { url: String(url), init }; calls.push(c);
    const next = sequence.shift();
    if (!next) throw new Error(`unexpected fetch ${url}`);
    return next(c);
  }));
  return calls;
}
const ok = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

beforeAll(async () => {
  const org = await db.organization.create({ data: { name: "Video org", subscription: { create: { plan: "starter", status: "active" } } } });
  orgId = org.id;
  wsId = (await db.workspace.create({ data: { organizationId: org.id, name: "V", slug: `v-${Date.now()}` } })).id;
  userId = (await db.user.create({ data: { email: `v${Date.now()}@t.io`, name: "Vee", passwordHash: "x" } })).id;
  await db.membership.create({ data: { userId, workspaceId: wsId, role: "OWNER" } });
});
afterEach(() => { vi.unstubAllGlobals(); delete process.env.GEMINI_API_KEY; delete process.env.OPENAI_API_KEY; delete process.env.VIDEO_PROVIDER; delete process.env.VIDEO_MODEL; });
afterAll(async () => {
  for (const a of await db.mediaAsset.findMany({ where: { workspaceId: wsId } })) await deleteObject(a.storageKey);
  await db.organization.delete({ where: { id: orgId } });
  await db.user.delete({ where: { id: userId } });
});

const base = () => ({ workspaceId: wsId, organizationId: orgId, userId, aspectRatio: "9:16" as const, durationSec: 8 });

describe("video provider selection", () => {
  it("is unconfigured without a key and picks whichever key is set", () => {
    expect(videoConfig().configured).toBe(false);
    process.env.OPENAI_API_KEY = "sk-test";
    expect(videoProvider()?.id).toBe("sora");
    process.env.GEMINI_API_KEY = "g-test";
    expect(videoProvider()?.id).toBe("veo");
    process.env.VIDEO_PROVIDER = "sora";
    expect(videoProvider()?.id).toBe("sora");
  });
  it("offers the lengths each model can render", () => {
    process.env.GEMINI_API_KEY = "g";
    expect(videoProvider()?.durations).toEqual([8]);
    process.env.VIDEO_MODEL = "veo-3.1-generate-preview";
    expect(videoProvider()?.durations).toEqual([4, 6, 8]);
  });
});

describe("video generation lifecycle", () => {
  it("starts a Veo render, polls it, and saves the finished file as a media asset", async () => {
    process.env.GEMINI_API_KEY = "g-test";
    const calls = mockProvider([
      ok({ name: "models/veo-3.0-generate-001/operations/op1" }),
      ok({ name: "op1", done: false }),
      ok({ name: "op1", done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: "https://files.example/v.mp4" } }] } } }),
      () => new Response(MP4, { status: 200 }),
    ]);
    const job = await startVideo({ ...base(), prompt: "A latte on a sunny café counter, slow push-in" });
    expect(job.status).toBe("running");
    const startBody = JSON.parse(String(calls[0].init!.body));
    expect(calls[0].url).toMatch(/veo-3\.0-generate-001:predictLongRunning$/);
    expect(startBody.parameters).toEqual({ aspectRatio: "9:16", durationSeconds: 8 });

    expect(await advanceVideoJobs({ workspaceId: wsId, minIntervalMs: 0 })).toBe(0); // still rendering
    expect(await advanceVideoJobs({ workspaceId: wsId, minIntervalMs: 0 })).toBe(1);
    const done = await db.videoGeneration.findUniqueOrThrow({ where: { id: job.id } });
    expect(done.status).toBe("succeeded");
    const asset = await db.mediaAsset.findUniqueOrThrow({ where: { id: done.assetId! } });
    expect(asset).toMatchObject({ kind: "video", mimeType: "video/mp4", workspaceId: wsId, altText: job.prompt });
    expect(asset.tags).toContain("ai-generated");
    expect(await db.notification.count({ where: { userId, type: "video" } })).toBe(1);
  });

  it("marks a Sora render failed with the provider's reason and doesn't count a rejected start", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    const before = (await db.usageCounter.findFirst({ where: { organizationId: orgId, metric: "video_generations" } }))?.value ?? 0;
    mockProvider([() => new Response(JSON.stringify({ error: { message: "Prompt violates policy" } }), { status: 400 })]);
    await expect(startVideo({ ...base(), prompt: "Something the provider refuses outright" })).rejects.toThrow(/Prompt violates policy/);
    expect((await db.usageCounter.findFirst({ where: { organizationId: orgId, metric: "video_generations" } }))?.value ?? 0).toBe(before);

    const calls = mockProvider([ok({ id: "video_1", status: "queued" }), ok({ id: "video_1", status: "failed", error: { message: "Moderation blocked" } })]);
    const job = await startVideo({ ...base(), aspectRatio: "16:9", prompt: "A runner cresting a misty hill at dawn" });
    expect(JSON.parse(String(calls[0].init!.body))).toMatchObject({ model: "sora-2", seconds: "8", size: "1280x720" });
    await advanceVideoJobs({ workspaceId: wsId, minIntervalMs: 0 });
    expect(await db.videoGeneration.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: "failed", error: "Moderation blocked" });
  });

  it("rejects lengths the model can't render and enforces the monthly plan limit", async () => {
    process.env.GEMINI_API_KEY = "g-test";
    await expect(startVideo({ ...base(), durationSec: 5, prompt: "A long enough prompt here" })).rejects.toThrow(/8 second/);
    await db.usageCounter.updateMany({ where: { organizationId: orgId, metric: "video_generations" }, data: { value: 10 } }); // Starter allows 10
    await expect(startVideo({ ...base(), prompt: "A long enough prompt here" })).rejects.toBeInstanceOf(PlanLimitError);
  });
});
