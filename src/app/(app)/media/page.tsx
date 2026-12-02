import { requireCtx } from "@/lib/auth";
import { db } from "@/lib/db";
import { getPlan, usage } from "@/lib/billing";
import { isUnlimited } from "@/lib/plans";
import { videoConfig } from "@/lib/video";
import { PageHeader } from "@/components/ui";
import { MediaLibrary } from "./MediaLibrary";
import { listVideos } from "../_actions/video";
export const metadata = { title: "Media library" };
// Checking a render can include downloading the finished file into storage.
export const maxDuration = 60;
export default async function MediaPage() {
  const ctx = await requireCtx();
  const allowed = ctx.can("ai.use") && ctx.can("media.manage");
  const [assets, folders, videos, plan, used] = await Promise.all([
    db.mediaAsset.findMany({ where: { workspaceId: ctx.workspace.id }, orderBy: { createdAt: "desc" }, take: 500 }),
    db.mediaFolder.findMany({ where: { workspaceId: ctx.workspace.id }, orderBy: { name: "asc" } }),
    allowed ? listVideos() : Promise.resolve({ jobs: [], assets: [] }),
    getPlan(ctx.workspace.organizationId),
    usage(ctx.workspace.organizationId),
  ]);
  const limit = plan.plan.limits.videosPerMonth;
  return (<><PageHeader title="Media library" />
    <MediaLibrary initial={JSON.parse(JSON.stringify(assets))} folders={folders} canManage={ctx.can("media.manage")}
      video={{ allowed, config: videoConfig(), jobs: videos.jobs, remaining: isUnlimited(limit) ? null : Math.max(0, limit - used.videos) }} /></>);
}
