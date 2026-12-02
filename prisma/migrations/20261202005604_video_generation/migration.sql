-- CreateTable
CREATE TABLE "public"."VideoGeneration" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "prompt" TEXT NOT NULL,
    "aspectRatio" TEXT NOT NULL,
    "durationSec" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "externalId" TEXT,
    "error" TEXT,
    "assetId" TEXT,
    "campaignId" TEXT,
    "folderId" TEXT,
    "checkedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "VideoGeneration_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "VideoGeneration_workspaceId_createdAt_idx" ON "public"."VideoGeneration"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "VideoGeneration_status_idx" ON "public"."VideoGeneration"("status");

-- AddForeignKey
ALTER TABLE "public"."VideoGeneration" ADD CONSTRAINT "VideoGeneration_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "public"."Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
