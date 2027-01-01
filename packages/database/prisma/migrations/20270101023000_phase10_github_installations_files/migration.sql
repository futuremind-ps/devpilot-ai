-- Phase 10 W5: GitHub App installation -> workspace mapping + stored-file
-- metadata. Additions only; no existing column is altered or dropped.
-- RLS follows the Phase 9 pattern (default-deny + tenant context) in the
-- same migration that creates each tenant table.

-- CreateEnum
CREATE TYPE "GithubAccountType" AS ENUM ('USER', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "GithubInstallationStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'REMOVED');

-- CreateEnum
CREATE TYPE "StorageProvider" AS ENUM ('LOCAL', 'S3', 'R2', 'MINIO');

-- CreateEnum
CREATE TYPE "FileScanStatus" AS ENUM ('PENDING', 'CLEAN', 'INFECTED', 'FAILED', 'SKIPPED');

-- CreateTable: GitHub App installation mapping.
-- installationId is GLOBALLY unique, so the same GitHub installation can
-- never be linked to two workspaces. This constraint is the last line of
-- defence only: before inserting, the service must verify through the
-- GitHub API (App credentials) that the linking user controls the
-- installation, otherwise anyone could claim someone else's installation.
CREATE TABLE "GithubInstallation" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "installationId" BIGINT NOT NULL,
    "accountId" BIGINT,
    "accountLogin" TEXT NOT NULL,
    "accountType" "GithubAccountType" NOT NULL,
    "permissions" JSONB NOT NULL DEFAULT '{}',
    "events" JSONB NOT NULL DEFAULT '[]',
    "repositorySelection" TEXT,
    "status" "GithubInstallationStatus" NOT NULL DEFAULT 'ACTIVE',
    "suspendedAt" TIMESTAMP(3),
    "removedAt" TIMESTAMP(3),
    "linkedById" TEXT,
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastEventAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GithubInstallation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "GithubInstallation_installationId_key" ON "GithubInstallation"("installationId");
CREATE INDEX "GithubInstallation_workspaceId_idx" ON "GithubInstallation"("workspaceId");
CREATE INDEX "GithubInstallation_workspaceId_status_idx" ON "GithubInstallation"("workspaceId", "status");
CREATE INDEX "GithubInstallation_accountLogin_idx" ON "GithubInstallation"("accountLogin");

ALTER TABLE "GithubInstallation" ADD CONSTRAINT "GithubInstallation_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GithubInstallation" ADD CONSTRAINT "GithubInstallation_linkedById_fkey"
  FOREIGN KEY ("linkedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Repositories imported through the App point at their installation.
ALTER TABLE "Repository" ADD COLUMN "githubInstallationId" TEXT;
CREATE INDEX "Repository_githubInstallationId_idx" ON "Repository"("githubInstallationId");
ALTER TABLE "Repository" ADD CONSTRAINT "Repository_githubInstallationId_fkey"
  FOREIGN KEY ("githubInstallationId") REFERENCES "GithubInstallation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable: object-storage file metadata (bytes live in the storage
-- provider; this row is the tenant record and the quota unit).
-- Quota usage = SUM("sizeBytes") WHERE "workspaceId" = $1 AND "deletedAt" IS NULL.
CREATE TABLE "StoredFile" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "bucket" TEXT,
    "provider" "StorageProvider" NOT NULL DEFAULT 'LOCAL',
    "originalName" TEXT,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" BIGINT NOT NULL,
    "checksumSha256" TEXT,
    "uploadedById" TEXT,
    "scanStatus" "FileScanStatus" NOT NULL DEFAULT 'PENDING',
    "scannedAt" TIMESTAMP(3),
    "scanDetails" JSONB,
    "purpose" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoredFile_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "StoredFile_sizeBytes_nonnegative_check" CHECK ("sizeBytes" >= 0)
);

CREATE UNIQUE INDEX "StoredFile_storageKey_key" ON "StoredFile"("storageKey");
CREATE INDEX "StoredFile_workspaceId_idx" ON "StoredFile"("workspaceId");
CREATE INDEX "StoredFile_workspaceId_deletedAt_idx" ON "StoredFile"("workspaceId", "deletedAt");
CREATE INDEX "StoredFile_workspaceId_scanStatus_idx" ON "StoredFile"("workspaceId", "scanStatus");
CREATE INDEX "StoredFile_workspaceId_createdAt_idx" ON "StoredFile"("workspaceId", "createdAt");
CREATE INDEX "StoredFile_uploadedById_idx" ON "StoredFile"("uploadedById");
CREATE INDEX "StoredFile_checksumSha256_idx" ON "StoredFile"("checksumSha256");

ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StoredFile" ADD CONSTRAINT "StoredFile_uploadedById_fkey"
  FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ------------------------------------------------------------------------ RLS
-- Same pattern as Phase 9 (20270101021000_phase9_rls): default-deny,
-- tenant context via app.workspace_id, bypass only on the system lane
-- (e.g. GitHub webhook resolving installationId -> workspace before the
-- tenant context is bound).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "GithubInstallation" TO devpilot_app;
ALTER TABLE "GithubInstallation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "GithubInstallation" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "GithubInstallation";
CREATE POLICY tenant_isolation ON "GithubInstallation" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "StoredFile" TO devpilot_app;
ALTER TABLE "StoredFile" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "StoredFile" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "StoredFile";
CREATE POLICY tenant_isolation ON "StoredFile" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());
