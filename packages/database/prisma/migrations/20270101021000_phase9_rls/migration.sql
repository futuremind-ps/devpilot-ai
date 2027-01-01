-- Phase 9 P0: PostgreSQL Row-Level Security (tenant isolation, defense in depth).
--
-- Model: default-DENY. A row is visible/writable only when the session-local
-- settings bound by the API match the row:
--   app.workspace_id  -- current tenant (set per transaction by PrismaStore)
--   app.user_id       -- current user   (personal tables)
--   app.bypass_rls    -- 'on' ONLY for trusted system operations that have no
--                        tenant context (pre-auth lookups by token hash/email,
--                        webhook ingestion, cron/monitor sweeps, super-admin).
--                        Anything that can run arbitrary SQL as the app role
--                        could set this flag, so RLS here protects against
--                        application query mistakes (a missing workspaceId
--                        filter), NOT against a leaked app-role credential.
--                        Keep the credential server-side only.
--
-- Role: creates `devpilot_app` (NOLOGIN, NOSUPERUSER, NOBYPASSRLS, DML only).
-- The table owner / superuser bypasses RLS even with FORCE (superuser) or
-- without FORCE (owner), so production MUST connect the API as devpilot_app,
-- never as the migration/owner role. Operator step before first deploy:
--   ALTER ROLE devpilot_app LOGIN PASSWORD '<secret from vault>';
--   -- DATABASE_URL=postgresql://devpilot_app:<secret>@host:5432/devpilot
-- Migrations keep running as the owner role (separate MIGRATE_DATABASE_URL).
-- See docs/phase9-rls.md.
--
-- FORCE ROW LEVEL SECURITY is set so even the owner is subject to policies
-- (superusers still bypass; that is why the app must not be one).

-- ---------------------------------------------------------------- role
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'devpilot_app') THEN
    CREATE ROLE devpilot_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  ELSE
    ALTER ROLE devpilot_app NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO devpilot_app', current_database());
END
$$;
GRANT USAGE ON SCHEMA public TO devpilot_app;
REVOKE CREATE ON SCHEMA public FROM devpilot_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO devpilot_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO devpilot_app;
-- Future tables created by the migration (owner) role get DML for the app role;
-- RLS policies for new tenant tables must still be added in their migration.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO devpilot_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO devpilot_app;
-- The app role must never read/forge migration history.
DO $$
BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE public._prisma_migrations FROM devpilot_app;
  END IF;
END
$$;

-- ---------------------------------------------------------------- helpers
-- missing_ok=true: unset setting => '' (never equals a real id) => deny.
CREATE OR REPLACE FUNCTION public.app_workspace_id() RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT coalesce(pg_catalog.current_setting('app.workspace_id', true), '') $$;
CREATE OR REPLACE FUNCTION public.app_user_id() RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT coalesce(pg_catalog.current_setting('app.user_id', true), '') $$;
CREATE OR REPLACE FUNCTION public.app_rls_bypass() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT coalesce(pg_catalog.current_setting('app.bypass_rls', true), '') = 'on' $$;
REVOKE ALL ON FUNCTION public.app_workspace_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_user_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_rls_bypass() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_workspace_id() TO devpilot_app;
GRANT EXECUTE ON FUNCTION public.app_user_id() TO devpilot_app;
GRANT EXECUTE ON FUNCTION public.app_rls_bypass() TO devpilot_app;



-- ------------------------------------------------- workspace-scoped tables


ALTER TABLE "Team" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Team" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Team";
CREATE POLICY tenant_isolation ON "Team" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "TeamMember" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TeamMember" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "TeamMember";
CREATE POLICY tenant_isolation ON "TeamMember" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Project" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Project" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Project";
CREATE POLICY tenant_isolation ON "Project" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "ProjectMember" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProjectMember" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "ProjectMember";
CREATE POLICY tenant_isolation ON "ProjectMember" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Milestone" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Milestone" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Milestone";
CREATE POLICY tenant_isolation ON "Milestone" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Sprint" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Sprint" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Sprint";
CREATE POLICY tenant_isolation ON "Sprint" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Task" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Task" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Task";
CREATE POLICY tenant_isolation ON "Task" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "TaskDependency" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TaskDependency" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "TaskDependency";
CREATE POLICY tenant_isolation ON "TaskDependency" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "TaskComment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TaskComment" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "TaskComment";
CREATE POLICY tenant_isolation ON "TaskComment" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "TaskLabel" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TaskLabel" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "TaskLabel";
CREATE POLICY tenant_isolation ON "TaskLabel" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Invitation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Invitation" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Invitation";
CREATE POLICY tenant_isolation ON "Invitation" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Integration" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Integration" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Integration";
CREATE POLICY tenant_isolation ON "Integration" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Repository" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Repository" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Repository";
CREATE POLICY tenant_isolation ON "Repository" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "PullRequest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PullRequest" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "PullRequest";
CREATE POLICY tenant_isolation ON "PullRequest" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "RepositoryBranch" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RepositoryBranch" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "RepositoryBranch";
CREATE POLICY tenant_isolation ON "RepositoryBranch" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "RepositoryCommit" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RepositoryCommit" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "RepositoryCommit";
CREATE POLICY tenant_isolation ON "RepositoryCommit" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "CommitTaskLink" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CommitTaskLink" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "CommitTaskLink";
CREATE POLICY tenant_isolation ON "CommitTaskLink" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "RepositoryIssue" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RepositoryIssue" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "RepositoryIssue";
CREATE POLICY tenant_isolation ON "RepositoryIssue" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "RepositoryRelease" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RepositoryRelease" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "RepositoryRelease";
CREATE POLICY tenant_isolation ON "RepositoryRelease" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "CheckRun" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CheckRun" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "CheckRun";
CREATE POLICY tenant_isolation ON "CheckRun" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "AiMessage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AiMessage" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AiMessage";
CREATE POLICY tenant_isolation ON "AiMessage" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "AiUsageLog" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AiUsageLog" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AiUsageLog";
CREATE POLICY tenant_isolation ON "AiUsageLog" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "AiCodeReview" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AiCodeReview" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AiCodeReview";
CREATE POLICY tenant_isolation ON "AiCodeReview" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "AiReviewFinding" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AiReviewFinding" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AiReviewFinding";
CREATE POLICY tenant_isolation ON "AiReviewFinding" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "KnowledgeBase" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "KnowledgeBase" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "KnowledgeBase";
CREATE POLICY tenant_isolation ON "KnowledgeBase" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Document" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Document" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Document";
CREATE POLICY tenant_isolation ON "Document" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "DocumentChunk" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DocumentChunk" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "DocumentChunk";
CREATE POLICY tenant_isolation ON "DocumentChunk" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "SecurityScan" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SecurityScan" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "SecurityScan";
CREATE POLICY tenant_isolation ON "SecurityScan" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Vulnerability" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Vulnerability" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Vulnerability";
CREATE POLICY tenant_isolation ON "Vulnerability" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "ApiMonitor" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ApiMonitor" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "ApiMonitor";
CREATE POLICY tenant_isolation ON "ApiMonitor" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "MonitorCheck" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "MonitorCheck" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "MonitorCheck";
CREATE POLICY tenant_isolation ON "MonitorCheck" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Incident" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Incident" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Incident";
CREATE POLICY tenant_isolation ON "Incident" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Channel" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Channel" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Channel";
CREATE POLICY tenant_isolation ON "Channel" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "ChannelMember" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChannelMember" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "ChannelMember";
CREATE POLICY tenant_isolation ON "ChannelMember" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Message" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Message" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Message";
CREATE POLICY tenant_isolation ON "Message" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Client" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Client" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Client";
CREATE POLICY tenant_isolation ON "Client" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Lead" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Lead" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Lead";
CREATE POLICY tenant_isolation ON "Lead" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Opportunity" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Opportunity" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Opportunity";
CREATE POLICY tenant_isolation ON "Opportunity" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Proposal" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Proposal" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Proposal";
CREATE POLICY tenant_isolation ON "Proposal" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Invoice" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Invoice" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Invoice";
CREATE POLICY tenant_isolation ON "Invoice" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "InvoiceItem" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "InvoiceItem" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "InvoiceItem";
CREATE POLICY tenant_isolation ON "InvoiceItem" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Subscription" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Subscription" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Subscription";
CREATE POLICY tenant_isolation ON "Subscription" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "UsageRecord" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "UsageRecord" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "UsageRecord";
CREATE POLICY tenant_isolation ON "UsageRecord" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "AutomationWorkflow" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AutomationWorkflow" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AutomationWorkflow";
CREATE POLICY tenant_isolation ON "AutomationWorkflow" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "AutomationExecution" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AutomationExecution" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AutomationExecution";
CREATE POLICY tenant_isolation ON "AutomationExecution" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "SupportTicket" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SupportTicket" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "SupportTicket";
CREATE POLICY tenant_isolation ON "SupportTicket" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "AiProjectDraft" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AiProjectDraft" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AiProjectDraft";
CREATE POLICY tenant_isolation ON "AiProjectDraft" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Contact" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Contact" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Contact";
CREATE POLICY tenant_isolation ON "Contact" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "FollowUp" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FollowUp" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "FollowUp";
CREATE POLICY tenant_isolation ON "FollowUp" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Coupon" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Coupon" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Coupon";
CREATE POLICY tenant_isolation ON "Coupon" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "Payment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Payment" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Payment";
CREATE POLICY tenant_isolation ON "Payment" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "MessageReaction" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "MessageReaction" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "MessageReaction";
CREATE POLICY tenant_isolation ON "MessageReaction" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());


-- workspaceId nullable, NULL rows are system-only (unrouted webhooks,
-- platform audit events, platform AI providers incl. encrypted keys):


ALTER TABLE "WebhookEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WebhookEvent" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "WebhookEvent";
CREATE POLICY tenant_isolation ON "WebhookEvent" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "AuditLog" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AuditLog" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AuditLog";
CREATE POLICY tenant_isolation ON "AuditLog" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "AiProvider" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AiProvider" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AiProvider";
CREATE POLICY tenant_isolation ON "AiProvider" FOR ALL
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());


-- workspaceId nullable, NULL rows are shared catalog (system roles,
-- platform plans, global feature flags): readable by any bound tenant,
-- writable only inside its own workspace (or bypass). Split policies so
-- DELETE/UPDATE cannot touch the shared NULL rows.


ALTER TABLE "Role" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Role" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_select ON "Role";
DROP POLICY IF EXISTS tenant_insert ON "Role";
DROP POLICY IF EXISTS tenant_update ON "Role";
DROP POLICY IF EXISTS tenant_delete ON "Role";
CREATE POLICY tenant_select ON "Role" FOR SELECT
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id() OR "workspaceId" IS NULL);
CREATE POLICY tenant_insert ON "Role" FOR INSERT
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());
CREATE POLICY tenant_update ON "Role" FOR UPDATE
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());
CREATE POLICY tenant_delete ON "Role" FOR DELETE
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "SubscriptionPlan" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SubscriptionPlan" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_select ON "SubscriptionPlan";
DROP POLICY IF EXISTS tenant_insert ON "SubscriptionPlan";
DROP POLICY IF EXISTS tenant_update ON "SubscriptionPlan";
DROP POLICY IF EXISTS tenant_delete ON "SubscriptionPlan";
CREATE POLICY tenant_select ON "SubscriptionPlan" FOR SELECT
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id() OR "workspaceId" IS NULL);
CREATE POLICY tenant_insert ON "SubscriptionPlan" FOR INSERT
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());
CREATE POLICY tenant_update ON "SubscriptionPlan" FOR UPDATE
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());
CREATE POLICY tenant_delete ON "SubscriptionPlan" FOR DELETE
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());

ALTER TABLE "FeatureFlag" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FeatureFlag" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_select ON "FeatureFlag";
DROP POLICY IF EXISTS tenant_insert ON "FeatureFlag";
DROP POLICY IF EXISTS tenant_update ON "FeatureFlag";
DROP POLICY IF EXISTS tenant_delete ON "FeatureFlag";
CREATE POLICY tenant_select ON "FeatureFlag" FOR SELECT
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id() OR "workspaceId" IS NULL);
CREATE POLICY tenant_insert ON "FeatureFlag" FOR INSERT
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());
CREATE POLICY tenant_update ON "FeatureFlag" FOR UPDATE
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());
CREATE POLICY tenant_delete ON "FeatureFlag" FOR DELETE
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());


-- ------------------------------------------------- personal (user) tables


ALTER TABLE "Session" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Session" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Session";
CREATE POLICY tenant_isolation ON "Session" FOR ALL
  USING (public.app_rls_bypass() OR "userId" = public.app_user_id())
  WITH CHECK (public.app_rls_bypass() OR "userId" = public.app_user_id());

ALTER TABLE "AuthToken" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AuthToken" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AuthToken";
CREATE POLICY tenant_isolation ON "AuthToken" FOR ALL
  USING (public.app_rls_bypass() OR "userId" = public.app_user_id())
  WITH CHECK (public.app_rls_bypass() OR "userId" = public.app_user_id());

ALTER TABLE "RecoveryCode" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RecoveryCode" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "RecoveryCode";
CREATE POLICY tenant_isolation ON "RecoveryCode" FOR ALL
  USING (public.app_rls_bypass() OR "userId" = public.app_user_id())
  WITH CHECK (public.app_rls_bypass() OR "userId" = public.app_user_id());

ALTER TABLE "WebAuthnCredential" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WebAuthnCredential" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "WebAuthnCredential";
CREATE POLICY tenant_isolation ON "WebAuthnCredential" FOR ALL
  USING (public.app_rls_bypass() OR "userId" = public.app_user_id())
  WITH CHECK (public.app_rls_bypass() OR "userId" = public.app_user_id());

ALTER TABLE "PushDevice" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PushDevice" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "PushDevice";
CREATE POLICY tenant_isolation ON "PushDevice" FOR ALL
  USING (public.app_rls_bypass() OR "userId" = public.app_user_id())
  WITH CHECK (public.app_rls_bypass() OR "userId" = public.app_user_id());

ALTER TABLE "OAuthAccount" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "OAuthAccount" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "OAuthAccount";
CREATE POLICY tenant_isolation ON "OAuthAccount" FOR ALL
  USING (public.app_rls_bypass() OR "userId" = public.app_user_id())
  WITH CHECK (public.app_rls_bypass() OR "userId" = public.app_user_id());

ALTER TABLE "LoginEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LoginEvent" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "LoginEvent";
CREATE POLICY tenant_isolation ON "LoginEvent" FOR ALL
  USING (public.app_rls_bypass() OR "userId" = public.app_user_id())
  WITH CHECK (public.app_rls_bypass() OR "userId" = public.app_user_id());

ALTER TABLE "AuthDeliveryLog" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AuthDeliveryLog" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AuthDeliveryLog";
CREATE POLICY tenant_isolation ON "AuthDeliveryLog" FOR ALL
  USING (public.app_rls_bypass() OR "userId" = public.app_user_id())
  WITH CHECK (public.app_rls_bypass() OR "userId" = public.app_user_id());

ALTER TABLE "WebAuthnChallenge" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WebAuthnChallenge" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "WebAuthnChallenge";
CREATE POLICY tenant_isolation ON "WebAuthnChallenge" FOR ALL
  USING (public.app_rls_bypass() OR "userId" = public.app_user_id())
  WITH CHECK (public.app_rls_bypass() OR "userId" = public.app_user_id());


-- User: only self (or bypass). Password/TOTP hashes live here, so no
-- tenant-wide read; comment author-name joins under a tenant context return
-- no author row (API falls back to empty name) -- documented gap, see docs.


ALTER TABLE "User" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "User" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_select ON "User";
DROP POLICY IF EXISTS tenant_insert ON "User";
DROP POLICY IF EXISTS tenant_update ON "User";
DROP POLICY IF EXISTS tenant_delete ON "User";
CREATE POLICY tenant_select ON "User" FOR SELECT
  USING (public.app_rls_bypass() OR "id" = public.app_user_id());
CREATE POLICY tenant_insert ON "User" FOR INSERT
  WITH CHECK (public.app_rls_bypass() OR "id" = public.app_user_id());
CREATE POLICY tenant_update ON "User" FOR UPDATE
  USING (public.app_rls_bypass() OR "id" = public.app_user_id())
  WITH CHECK (public.app_rls_bypass() OR "id" = public.app_user_id());
CREATE POLICY tenant_delete ON "User" FOR DELETE
  USING (public.app_rls_bypass());


-- Workspace: readable by bound tenant, its owner, or any member (so a user
-- can list their workspaces under a user context); writable only as the
-- bound tenant. Creating a workspace requires ownerId = bound user.


ALTER TABLE "Workspace" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Workspace" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_select ON "Workspace";
DROP POLICY IF EXISTS tenant_insert ON "Workspace";
DROP POLICY IF EXISTS tenant_update ON "Workspace";
DROP POLICY IF EXISTS tenant_delete ON "Workspace";
CREATE POLICY tenant_select ON "Workspace" FOR SELECT
  USING (public.app_rls_bypass() OR "id" = public.app_workspace_id() OR "ownerId" = public.app_user_id() OR EXISTS (SELECT 1 FROM "WorkspaceMember" m WHERE m."workspaceId" = "Workspace"."id" AND m."userId" = public.app_user_id()));
CREATE POLICY tenant_insert ON "Workspace" FOR INSERT
  WITH CHECK (public.app_rls_bypass() OR "ownerId" = public.app_user_id());
CREATE POLICY tenant_update ON "Workspace" FOR UPDATE
  USING (public.app_rls_bypass() OR "id" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "id" = public.app_workspace_id());
CREATE POLICY tenant_delete ON "Workspace" FOR DELETE
  USING (public.app_rls_bypass() OR "id" = public.app_workspace_id());


-- WorkspaceMember: a user can see their own memberships across workspaces
-- (membership check / workspace list); writes only inside the bound tenant.
-- Invitation acceptance (joining a workspace you are not bound to yet) runs
-- on the bypass lane in the API today.


ALTER TABLE "WorkspaceMember" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WorkspaceMember" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_select ON "WorkspaceMember";
DROP POLICY IF EXISTS tenant_insert ON "WorkspaceMember";
DROP POLICY IF EXISTS tenant_update ON "WorkspaceMember";
DROP POLICY IF EXISTS tenant_delete ON "WorkspaceMember";
CREATE POLICY tenant_select ON "WorkspaceMember" FOR SELECT
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id() OR "userId" = public.app_user_id());
CREATE POLICY tenant_insert ON "WorkspaceMember" FOR INSERT
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());
CREATE POLICY tenant_update ON "WorkspaceMember" FOR UPDATE
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id())
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());
CREATE POLICY tenant_delete ON "WorkspaceMember" FOR DELETE
  USING (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());


-- Notification: readable/markable only by its recipient inside the tenant;
-- insertable for another user of the same tenant (mentions, assignments).


ALTER TABLE "Notification" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Notification" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_select ON "Notification";
DROP POLICY IF EXISTS tenant_insert ON "Notification";
DROP POLICY IF EXISTS tenant_update ON "Notification";
DROP POLICY IF EXISTS tenant_delete ON "Notification";
CREATE POLICY tenant_select ON "Notification" FOR SELECT
  USING (public.app_rls_bypass() OR ("workspaceId" = public.app_workspace_id() AND "userId" = public.app_user_id()));
CREATE POLICY tenant_insert ON "Notification" FOR INSERT
  WITH CHECK (public.app_rls_bypass() OR "workspaceId" = public.app_workspace_id());
CREATE POLICY tenant_update ON "Notification" FOR UPDATE
  USING (public.app_rls_bypass() OR ("workspaceId" = public.app_workspace_id() AND "userId" = public.app_user_id()))
  WITH CHECK (public.app_rls_bypass() OR ("workspaceId" = public.app_workspace_id() AND "userId" = public.app_user_id()));
CREATE POLICY tenant_delete ON "Notification" FOR DELETE
  USING (public.app_rls_bypass() OR ("workspaceId" = public.app_workspace_id() AND "userId" = public.app_user_id()));


-- AiConversation: private to its owner inside the tenant. AiMessage has no
-- userId column, so it is workspace-scoped only (service checks ownership
-- of the parent conversation) -- documented gap.


ALTER TABLE "AiConversation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AiConversation" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AiConversation";
CREATE POLICY tenant_isolation ON "AiConversation" FOR ALL
  USING (public.app_rls_bypass() OR ("workspaceId" = public.app_workspace_id() AND "userId" = public.app_user_id()))
  WITH CHECK (public.app_rls_bypass() OR ("workspaceId" = public.app_workspace_id() AND "userId" = public.app_user_id()));


-- Implicit m-n join table Task<->TaskLabel (no workspaceId column):
-- visible/writable only when the task belongs to the bound tenant.


ALTER TABLE "_TaskLabels" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "_TaskLabels" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "_TaskLabels";
CREATE POLICY tenant_isolation ON "_TaskLabels" FOR ALL
  USING (public.app_rls_bypass() OR EXISTS (SELECT 1 FROM "Task" t WHERE t."id" = "_TaskLabels"."A" AND t."workspaceId" = public.app_workspace_id()))
  WITH CHECK (public.app_rls_bypass() OR EXISTS (SELECT 1 FROM "Task" t WHERE t."id" = "_TaskLabels"."A" AND t."workspaceId" = public.app_workspace_id()));


-- Global catalogs: readable by the app role, writable only on bypass lane.
-- Permission / RolePermission / AiModel carry no tenant data or secrets.


ALTER TABLE "Permission" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Permission" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_select ON "Permission";
DROP POLICY IF EXISTS tenant_insert ON "Permission";
DROP POLICY IF EXISTS tenant_update ON "Permission";
DROP POLICY IF EXISTS tenant_delete ON "Permission";
CREATE POLICY tenant_select ON "Permission" FOR SELECT
  USING (true);
CREATE POLICY tenant_insert ON "Permission" FOR INSERT
  WITH CHECK (public.app_rls_bypass());
CREATE POLICY tenant_update ON "Permission" FOR UPDATE
  USING (public.app_rls_bypass())
  WITH CHECK (public.app_rls_bypass());
CREATE POLICY tenant_delete ON "Permission" FOR DELETE
  USING (public.app_rls_bypass());

ALTER TABLE "RolePermission" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RolePermission" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_select ON "RolePermission";
DROP POLICY IF EXISTS tenant_insert ON "RolePermission";
DROP POLICY IF EXISTS tenant_update ON "RolePermission";
DROP POLICY IF EXISTS tenant_delete ON "RolePermission";
CREATE POLICY tenant_select ON "RolePermission" FOR SELECT
  USING (true);
CREATE POLICY tenant_insert ON "RolePermission" FOR INSERT
  WITH CHECK (public.app_rls_bypass());
CREATE POLICY tenant_update ON "RolePermission" FOR UPDATE
  USING (public.app_rls_bypass())
  WITH CHECK (public.app_rls_bypass());
CREATE POLICY tenant_delete ON "RolePermission" FOR DELETE
  USING (public.app_rls_bypass());

ALTER TABLE "AiModel" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AiModel" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_select ON "AiModel";
DROP POLICY IF EXISTS tenant_insert ON "AiModel";
DROP POLICY IF EXISTS tenant_update ON "AiModel";
DROP POLICY IF EXISTS tenant_delete ON "AiModel";
CREATE POLICY tenant_select ON "AiModel" FOR SELECT
  USING (true);
CREATE POLICY tenant_insert ON "AiModel" FOR INSERT
  WITH CHECK (public.app_rls_bypass());
CREATE POLICY tenant_update ON "AiModel" FOR UPDATE
  USING (public.app_rls_bypass())
  WITH CHECK (public.app_rls_bypass());
CREATE POLICY tenant_delete ON "AiModel" FOR DELETE
  USING (public.app_rls_bypass());


-- SystemSetting may hold secrets (isSecret): bypass lane only, no tenant read.


ALTER TABLE "SystemSetting" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SystemSetting" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "SystemSetting";
CREATE POLICY tenant_isolation ON "SystemSetting" FOR ALL
  USING (public.app_rls_bypass())
  WITH CHECK (public.app_rls_bypass());
