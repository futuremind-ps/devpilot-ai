-- Phase 10 W5: passkey credential fields, support-ticket admin fields +
-- replies/internal notes, and document versioning. Additions only.
-- WebAuthnCredential / WebAuthnChallenge / SupportTicket / Document already
-- carry Phase 9 RLS policies; the new SupportTicketMessage table gets its
-- policy here, in the migration that creates it.

-- CreateEnum
CREATE TYPE "TicketMessageVisibility" AS ENUM ('PUBLIC', 'INTERNAL');

-- CreateEnum
CREATE TYPE "TicketAuthorType" AS ENUM ('USER', 'ADMIN', 'SYSTEM');

-- Passkeys: authenticator metadata reported at registration/assertion.
-- Existing fields already cover credentialId (unique), publicKey, counter,
-- transports, deviceName and lastUsedAt; these complete the set.
ALTER TABLE "WebAuthnCredential" ADD COLUMN "name" TEXT;
ALTER TABLE "WebAuthnCredential" ADD COLUMN "aaguid" TEXT;
ALTER TABLE "WebAuthnCredential" ADD COLUMN "deviceType" TEXT;
ALTER TABLE "WebAuthnCredential" ADD COLUMN "backedUp" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "WebAuthnCredential" ADD COLUMN "backupEligible" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "WebAuthnCredential" ADD COLUMN "publicKeyAlgorithm" INTEGER;
CREATE INDEX "WebAuthnCredential_userId_createdAt_idx"
  ON "WebAuthnCredential"("userId", "createdAt");

-- Challenges: single-use consumption marker + optional credential binding.
-- Storage contract: short TTL in expiresAt, atomic consume via
--   UPDATE "WebAuthnChallenge" SET "usedAt" = now()
--   WHERE "challenge" = $1 AND "purpose" = $2
--     AND "usedAt" IS NULL AND "expiresAt" > now();
-- (0 rows updated = replayed/expired challenge, reject). A periodic job
-- deletes rows with expiresAt in the past. Rows with userId NULL
-- (discoverable-credential login) are reachable only on the RLS system
-- lane, like other pre-auth lookups.
ALTER TABLE "WebAuthnChallenge" ADD COLUMN "credentialId" TEXT;
ALTER TABLE "WebAuthnChallenge" ADD COLUMN "usedAt" TIMESTAMP(3);
CREATE INDEX "WebAuthnChallenge_userId_purpose_idx"
  ON "WebAuthnChallenge"("userId", "purpose");

-- Support tickets: admin-panel fields (status/priority/assignee already
-- existed). category/source/tags are service-validated.
ALTER TABLE "SupportTicket" ADD COLUMN "category" TEXT;
ALTER TABLE "SupportTicket" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'web';
ALTER TABLE "SupportTicket" ADD COLUMN "tags" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "SupportTicket" ADD COLUMN "firstResponseAt" TIMESTAMP(3);
ALTER TABLE "SupportTicket" ADD COLUMN "lastReplyAt" TIMESTAMP(3);
ALTER TABLE "SupportTicket" ADD COLUMN "slaDueAt" TIMESTAMP(3);
ALTER TABLE "SupportTicket" ADD COLUMN "closedAt" TIMESTAMP(3);
CREATE INDEX "SupportTicket_status_createdAt_idx" ON "SupportTicket"("status", "createdAt");
CREATE INDEX "SupportTicket_assigneeId_status_idx" ON "SupportTicket"("assigneeId", "status");

-- Ticket replies + internal notes. INTERNAL rows must never be returned
-- to the requester: RLS scopes to the workspace, visibility filtering is
-- a mandatory service-layer check.
CREATE TABLE "SupportTicketMessage" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "authorId" TEXT,
    "authorType" "TicketAuthorType" NOT NULL DEFAULT 'USER',
    "visibility" "TicketMessageVisibility" NOT NULL DEFAULT 'PUBLIC',
    "body" TEXT NOT NULL,
    "attachments" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupportTicketMessage_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SupportTicketMessage_workspaceId_idx" ON "SupportTicketMessage"("workspaceId");
CREATE INDEX "SupportTicketMessage_ticketId_createdAt_idx"
  ON "SupportTicketMessage"("ticketId", "createdAt");
CREATE INDEX "SupportTicketMessage_authorId_idx" ON "SupportTicketMessage"("authorId");

ALTER TABLE "SupportTicketMessage" ADD CONSTRAINT "SupportTicketMessage_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SupportTicketMessage" ADD CONSTRAINT "SupportTicketMessage_ticketId_fkey"
  FOREIGN KEY ("ticketId") REFERENCES "SupportTicket"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SupportTicketMessage" ADD CONSTRAINT "SupportTicketMessage_authorId_fkey"
  FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Document versioning: re-ingesting changed content creates a new Document
-- row (version = previous + 1, previousVersionId -> superseded row);
-- DocumentChunk.documentVersion (Phase 10 pgvector migration) mirrors it.
-- storedFileId links the uploaded source file (StoredFile, previous
-- migration); contentHash enables change detection/dedupe.
ALTER TABLE "Document" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Document" ADD COLUMN "previousVersionId" TEXT;
ALTER TABLE "Document" ADD COLUMN "contentHash" TEXT;
ALTER TABLE "Document" ADD COLUMN "storedFileId" TEXT;
CREATE UNIQUE INDEX "Document_storedFileId_key" ON "Document"("storedFileId");
CREATE INDEX "Document_previousVersionId_idx" ON "Document"("previousVersionId");
CREATE INDEX "Document_workspaceId_contentHash_idx" ON "Document"("workspaceId", "contentHash");
ALTER TABLE "Document" ADD CONSTRAINT "Document_previousVersionId_fkey"
  FOREIGN KEY ("previousVersionId") REFERENCES "Document"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Document" ADD CONSTRAINT "Document_storedFileId_fkey"
  FOREIGN KEY ("storedFileId") REFERENCES "StoredFile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ------------------------------------------------------------------------ RLS
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "SupportTicketMessage" TO devpilot_app;
ALTER TABLE "SupportTicketMessage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SupportTicketMessage" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "SupportTicketMessage";
CREATE POLICY tenant_isolation ON "SupportTicketMessage" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());
