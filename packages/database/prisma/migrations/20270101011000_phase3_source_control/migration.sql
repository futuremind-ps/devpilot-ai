-- DropIndex
DROP INDEX "WebhookEvent_provider_deliveryId_key";

-- AlterTable
ALTER TABLE "PullRequest" ADD COLUMN     "headSha" TEXT;

-- AlterTable
ALTER TABLE "Repository" ADD COLUMN     "ciStatus" TEXT NOT NULL DEFAULT 'unknown',
ADD COLUMN     "description" TEXT,
ADD COLUMN     "forks" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "language" TEXT,
ADD COLUMN     "lastSyncedAt" TIMESTAMP(3),
ADD COLUMN     "name" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "openIssues" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "owner" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "stars" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "WebhookEvent" ALTER COLUMN "workspaceId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "RepositoryBranch" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sha" TEXT NOT NULL DEFAULT '',
    "protected" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RepositoryBranch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RepositoryCommit" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "sha" TEXT NOT NULL,
    "message" TEXT NOT NULL DEFAULT '',
    "authorName" TEXT NOT NULL DEFAULT '',
    "authorLogin" TEXT,
    "url" TEXT NOT NULL DEFAULT '',
    "committedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RepositoryCommit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommitTaskLink" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "commitId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommitTaskLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RepositoryIssue" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'open',
    "authorLogin" TEXT,
    "url" TEXT,
    "labels" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RepositoryIssue_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RepositoryRelease" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "tagName" TEXT NOT NULL,
    "name" TEXT NOT NULL DEFAULT '',
    "url" TEXT,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RepositoryRelease_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CheckRun" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "conclusion" TEXT,
    "headSha" TEXT,
    "url" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CheckRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RepositoryBranch_workspaceId_idx" ON "RepositoryBranch"("workspaceId");

-- CreateIndex
CREATE INDEX "RepositoryBranch_repositoryId_idx" ON "RepositoryBranch"("repositoryId");

-- CreateIndex
CREATE UNIQUE INDEX "RepositoryBranch_repositoryId_name_key" ON "RepositoryBranch"("repositoryId", "name");

-- CreateIndex
CREATE INDEX "RepositoryCommit_workspaceId_idx" ON "RepositoryCommit"("workspaceId");

-- CreateIndex
CREATE INDEX "RepositoryCommit_repositoryId_committedAt_idx" ON "RepositoryCommit"("repositoryId", "committedAt");

-- CreateIndex
CREATE UNIQUE INDEX "RepositoryCommit_repositoryId_sha_key" ON "RepositoryCommit"("repositoryId", "sha");

-- CreateIndex
CREATE INDEX "CommitTaskLink_workspaceId_idx" ON "CommitTaskLink"("workspaceId");

-- CreateIndex
CREATE INDEX "CommitTaskLink_taskId_idx" ON "CommitTaskLink"("taskId");

-- CreateIndex
CREATE UNIQUE INDEX "CommitTaskLink_commitId_taskId_key" ON "CommitTaskLink"("commitId", "taskId");

-- CreateIndex
CREATE INDEX "RepositoryIssue_workspaceId_idx" ON "RepositoryIssue"("workspaceId");

-- CreateIndex
CREATE INDEX "RepositoryIssue_repositoryId_state_idx" ON "RepositoryIssue"("repositoryId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "RepositoryIssue_repositoryId_number_key" ON "RepositoryIssue"("repositoryId", "number");

-- CreateIndex
CREATE INDEX "RepositoryRelease_workspaceId_idx" ON "RepositoryRelease"("workspaceId");

-- CreateIndex
CREATE INDEX "RepositoryRelease_repositoryId_idx" ON "RepositoryRelease"("repositoryId");

-- CreateIndex
CREATE UNIQUE INDEX "RepositoryRelease_repositoryId_externalId_key" ON "RepositoryRelease"("repositoryId", "externalId");

-- CreateIndex
CREATE INDEX "CheckRun_workspaceId_idx" ON "CheckRun"("workspaceId");

-- CreateIndex
CREATE INDEX "CheckRun_repositoryId_idx" ON "CheckRun"("repositoryId");

-- CreateIndex
CREATE UNIQUE INDEX "CheckRun_repositoryId_externalId_key" ON "CheckRun"("repositoryId", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "WebhookEvent_provider_deliveryId_workspaceId_key" ON "WebhookEvent"("provider", "deliveryId", "workspaceId");

-- AddForeignKey
ALTER TABLE "RepositoryBranch" ADD CONSTRAINT "RepositoryBranch_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RepositoryBranch" ADD CONSTRAINT "RepositoryBranch_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "Repository"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RepositoryCommit" ADD CONSTRAINT "RepositoryCommit_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RepositoryCommit" ADD CONSTRAINT "RepositoryCommit_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "Repository"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommitTaskLink" ADD CONSTRAINT "CommitTaskLink_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommitTaskLink" ADD CONSTRAINT "CommitTaskLink_commitId_fkey" FOREIGN KEY ("commitId") REFERENCES "RepositoryCommit"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommitTaskLink" ADD CONSTRAINT "CommitTaskLink_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RepositoryIssue" ADD CONSTRAINT "RepositoryIssue_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RepositoryIssue" ADD CONSTRAINT "RepositoryIssue_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "Repository"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RepositoryRelease" ADD CONSTRAINT "RepositoryRelease_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RepositoryRelease" ADD CONSTRAINT "RepositoryRelease_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "Repository"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CheckRun" ADD CONSTRAINT "CheckRun_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CheckRun" ADD CONSTRAINT "CheckRun_repositoryId_fkey" FOREIGN KEY ("repositoryId") REFERENCES "Repository"("id") ON DELETE CASCADE ON UPDATE CASCADE;

