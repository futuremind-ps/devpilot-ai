# Database schema — DevPilot AI

Production target: **PostgreSQL + Prisma**. Source of truth: [`packages/database/prisma/schema.prisma`](packages/database/prisma/schema.prisma). The Phase 1/2 in-memory repository mirrors a subset (users, workspaces, members, projects, tasks) for dev/test only.

## Tenant isolation in data

- `Workspace` is the tenant root. Every tenant-scoped model has `workspaceId` + `@@index([workspaceId])` (composite indexes where queries need them, e.g. `Task @@index([workspaceId, status])`).
- The API resolves membership first, then filters every query by `workspaceId`. Cross-tenant IDs return 404 (ADR-0002). A query without a `workspaceId` filter on a tenant model is a bug.
- Child rows (e.g. `TaskComment`, `InvoiceItem`, `DocumentChunk`) also carry `workspaceId` denormalized, so isolation never depends on a join being written correctly.
- Global (non-tenant) models: `User`, `Session`, `OAuthAccount`, `Permission`, `SubscriptionPlan`, `SystemSetting`, `AiModel` (via provider). Nullable-tenant models: `Role`, `AiProvider`, `FeatureFlag`, `AuditLog` — `null` means platform-level.
- Deletes: cascade from workspace to its tenant data; `SetNull` for optional references (assignee, milestone, monitor…); `Restrict` where history must survive (workspace owner, task creator, subscription plan). Soft delete (`deletedAt`) on User, Workspace, Project, Task, TaskComment, Document, Channel, Message, Client, AutomationWorkflow, AiConversation.
- Secrets at rest: password hashes only; session/invitation tokens stored as hashes; OAuth/integration/AI keys in `*Enc` fields, encrypted by the app, never returned by the API.

## ERD (core)

```mermaid
erDiagram
    User ||--o{ Session : has
    User ||--o{ OAuthAccount : has
    User ||--o{ Workspace : owns
    Workspace ||--o{ WorkspaceMember : has
    User ||--o{ WorkspaceMember : joins
    Workspace ||--o{ Invitation : sends
    Workspace ||--o{ Role : defines
    Role ||--o{ RolePermission : grants
    Permission ||--o{ RolePermission : granted_by
    Workspace ||--o{ Team : has
    Team ||--o{ TeamMember : has
    Workspace ||--o{ Project : has
    Project ||--o{ ProjectMember : has
    Project ||--o{ Milestone : has
    Project ||--o{ Sprint : has
    Project ||--o{ Task : contains
    Task ||--o{ Task : subtasks
    Task ||--o{ TaskDependency : depends_on
    Task ||--o{ TaskComment : discussed_in
    Workspace ||--o{ TaskLabel : defines
    Task }o--o{ TaskLabel : labelled
    Workspace ||--o{ Integration : connects
    Integration ||--o{ Repository : syncs
    Repository ||--o{ PullRequest : has
    Integration ||--o{ WebhookEvent : receives
    AiProvider ||--o{ AiModel : offers
    Workspace ||--o{ AiConversation : has
    AiConversation ||--o{ AiMessage : contains
    Workspace ||--o{ AiCodeReview : runs
    PullRequest ||--o{ AiCodeReview : reviewed_by
    AiCodeReview ||--o{ AiReviewFinding : produces
    Workspace ||--o{ KnowledgeBase : has
    KnowledgeBase ||--o{ Document : contains
    Document ||--o{ DocumentChunk : chunked_into
    Workspace ||--o{ SecurityScan : runs
    SecurityScan ||--o{ Vulnerability : finds
    Workspace ||--o{ ApiMonitor : watches
    ApiMonitor ||--o{ MonitorCheck : checked_by
    ApiMonitor ||--o{ Incident : raises
    Workspace ||--o{ Channel : has
    Channel ||--o{ Message : contains
    Workspace ||--o{ Client : serves
    Client ||--o{ Lead : from
    Client ||--o{ Opportunity : pursues
    Opportunity ||--o{ Proposal : proposed_in
    Client ||--o{ Invoice : billed
    Invoice ||--o{ InvoiceItem : lines
    SubscriptionPlan ||--o{ Subscription : subscribed_as
    Workspace ||--o{ Subscription : pays
    Workspace ||--o{ UsageRecord : metered
    Workspace ||--o{ AutomationWorkflow : defines
    AutomationWorkflow ||--o{ AutomationExecution : runs
    Workspace ||--o{ SupportTicket : opens
    Workspace ||--o{ AuditLog : audited
    Workspace ||--o{ Notification : notifies
```

## Model groups

| Group | Models |
|---|---|
| Identity & tenancy | User, Session, OAuthAccount, Workspace, WorkspaceMember, Invitation, Role, Permission, RolePermission, Team, TeamMember |
| Projects & tasks | Project, ProjectMember, Milestone, Sprint, Task, TaskDependency, TaskComment, TaskLabel |
| Integrations | Integration, Repository, PullRequest, WebhookEvent |
| AI | AiProvider, AiModel, AiConversation, AiMessage, AiUsageLog, AiCodeReview, AiReviewFinding |
| Knowledge | KnowledgeBase, Document, DocumentChunk |
| Security & monitoring | SecurityScan, Vulnerability, AuditLog, ApiMonitor, MonitorCheck, Incident |
| Collaboration | Channel, ChannelMember, Message, Notification |
| CRM & billing | Client, Lead, Opportunity, Proposal, Invoice, InvoiceItem, SubscriptionPlan, Subscription, UsageRecord |
| Platform | AutomationWorkflow, AutomationExecution, FeatureFlag, SystemSetting, SupportTicket |

## Key constraints

- Unique: `User.email`, `Workspace.slug`, `WorkspaceMember(workspaceId,userId)`, `Project(workspaceId,key)`, `TaskLabel(workspaceId,name)`, `Repository(workspaceId,provider,externalId)`, `PullRequest(repositoryId,number)`, `WebhookEvent(provider,deliveryId)` (idempotency), `Invoice(workspaceId,number)`, `DocumentChunk(documentId,chunkIndex)`, `AiModel(providerId,modelId)`, `OAuthAccount(provider,providerAccountId)`, `Session.tokenHash`, `Invitation.tokenHash`.
- Money/tokens use `Decimal`, never floats. Timestamps `createdAt`/`updatedAt` on mutable models; append-only logs (`AuditLog`, `AiUsageLog`, `MonitorCheck`, `UsageRecord`) have `createdAt` only.
- Enums mirror API vocabulary: `WorkspaceRole`, `ProjectStatus`, `TaskStatus`, `TaskPriority`, `PlanTier`, `SubscriptionStatus`, `Severity`, plus per-domain statuses.

## pgvector note

Phase 10: embeddings live in `ChunkEmbedding` (one row per `(chunkId, embeddingModel)`, dimension-typed `vector(256/768/1024/1536)` columns, partial HNSW cosine index per column, raw-SQL access only — `Unsupported` fields are excluded from the Prisma client). `DocumentChunk.embedding` Json is legacy: backfilled by `20270101022000_phase10_pgvector`, kept for rollback, never used for similarity search. The migration fails fast (atomically) if the pgvector extension is unavailable, so every migration environment must provide it. See `docs/phase10-schema.md`.

Phase 10 also adds `GithubInstallation` (globally unique `installationId` → one workspace), `StoredFile` (object-storage metadata + quota unit), `SupportTicketMessage` (replies/internal notes), passkey credential metadata fields, and `Document` versioning — each new tenant table with Phase 9-pattern RLS in its creating migration.

## Migrations

Migrations live in `packages/database/prisma/migrations/` (latest: `20270101024000_phase10_passkeys_support_document_versions`). Apply with `prisma migrate deploy` as the owner/migration role; the API connects as `devpilot_app` (see `docs/phase9-rls.md`). Never edit an applied migration; never run `migrate reset` against shared/production data.
