-- AlterTable
ALTER TABLE "AiCodeReview" ADD COLUMN     "aiError" TEXT,
ADD COLUMN     "aiUsed" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "title" TEXT;

-- AlterTable
ALTER TABLE "AiProvider" ADD COLUMN     "apiKeyLast4" TEXT,
ADD COLUMN     "featureModels" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "inputCostPer1k" DECIMAL(12,6) NOT NULL DEFAULT 0,
ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'openai-compatible',
ADD COLUMN     "maxTokens" INTEGER NOT NULL DEFAULT 2048,
ADD COLUMN     "monthlyCostLimitUsd" DECIMAL(12,4),
ADD COLUMN     "monthlyTokenLimit" INTEGER,
ADD COLUMN     "outputCostPer1k" DECIMAL(12,6) NOT NULL DEFAULT 0,
ADD COLUMN     "temperature" DOUBLE PRECISION NOT NULL DEFAULT 0.2;

-- AlterTable
ALTER TABLE "AiReviewFinding" ADD COLUMN     "confidence" DOUBLE PRECISION NOT NULL DEFAULT 1,
ADD COLUMN     "evidence" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'static';

-- AlterTable
ALTER TABLE "AiUsageLog" ADD COLUMN     "modelName" TEXT,
ADD COLUMN     "providerId" TEXT,
ADD COLUMN     "providerKind" TEXT;

-- AlterTable
ALTER TABLE "Document" ADD COLUMN     "embeddingMethod" TEXT NOT NULL DEFAULT 'local-hash';

-- CreateTable
CREATE TABLE "AiProjectDraft" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "plan" JSONB NOT NULL,
    "projectId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiProjectDraft_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AiProjectDraft_workspaceId_status_idx" ON "AiProjectDraft"("workspaceId", "status");

-- AddForeignKey
ALTER TABLE "AiProjectDraft" ADD CONSTRAINT "AiProjectDraft_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

