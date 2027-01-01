import type { AiCodeReview, AiConversation, AiDocument, AiFeatureModels, AiMessage, AiProjectDraft, AiProvider, AiProviderKind, AppNotification, Integration, Label, Milestone, Project, RepoBranch, RepoCheckRun, RepoCommit, RepoIssue, RepoProvider, RepoPullRequest, RepoRelease, Repository, SecurityFinding, SecurityScan, ApiMonitor, Incident, MonitorCheck, Sprint, Task, TaskComment, TaskDependency, WorkspaceRole } from '@devpilot/shared';

export interface UserRecord {
  id: string; email: string; name: string; passwordHash: string; createdAt: string;
  // Phase 9 auth. Optional so pre-Phase-9 rows/fixtures stay valid.
  emailVerifiedAt?: string | null;
  failedLoginCount?: number;
  lockoutLevel?: number;
  lockedUntil?: string | null;
  /** AES-256-GCM ciphertext of the base32 TOTP secret; never serialized. */
  totpSecretEnc?: string | null;
  totpEnabledAt?: string | null;
  lastLoginAt?: string | null;
  /** Phase 9 account deletion: set on the anonymized tombstone row. The
   *  row itself is retained (pseudonymized) so shared-workspace content,
   *  billing history and the audit log keep a stable actor reference;
   *  email/name/password/MFA/sessions/devices are erased. See
   *  DevPilotService.deleteAccount for the full policy. */
  deletedAt?: string | null;
}
export interface WorkspaceRecord { id: string; name: string; slug: string; ownerId: string; createdAt: string }
export interface MemberRecord { workspaceId: string; userId: string; role: WorkspaceRole; createdAt: string }
export interface SessionRecord {
  id: string; userId: string; tokenHash: string; familyId: string;
  replacedById: string | null; rotatedAt: string | null; revokedAt: string | null;
  expiresAt: string; createdAt: string;
  // Phase 9: device/session management metadata (from login request).
  userAgent?: string | null; ipAddress?: string | null; lastUsedAt?: string | null;
}

// Phase 9 auth records. Raw tokens/codes are never stored, only SHA-256 hashes.
export type AuthTokenPurpose = 'email_verification' | 'password_reset';
export interface AuthTokenRecord {
  id: string; userId: string; purpose: AuthTokenPurpose; tokenHash: string;
  expiresAt: string; usedAt: string | null; createdAt: string;
}
export interface LoginEventRecord {
  id: string; userId: string | null; email: string; success: boolean;
  reason: string; ipAddress: string | null; userAgent: string | null;
  suspicious: boolean; createdAt: string;
}
export interface RecoveryCodeRecord {
  id: string; userId: string; codeHash: string; usedAt: string | null; createdAt: string;
}
export type OAuthProviderName = 'google' | 'github' | 'microsoft';
export interface OAuthAccountRecord {
  id: string; userId: string; provider: OAuthProviderName; providerAccountId: string;
  email: string | null; createdAt: string; updatedAt: string;
}
/** Delivery bookkeeping for auth mail. Metadata only — never the raw token.
 *  status 'returned_once_no_email_provider' is the honest interim state until
 *  an email provider is configured; nothing here claims a message was sent. */
export interface AuthDeliveryRecord {
  id: string; userId: string | null; purpose: AuthTokenPurpose; channel: string;
  status: string; createdAt: string;
}
// Phase 10 passkeys/WebAuthn. credentialId/publicKey are base64url strings
// (publicKey = SPKI DER); transports is a string array here and a JSON-array
// string in Prisma (docs/phase10-schema.md). The public key is not a secret
// but is still never serialized to clients (metadata-only API shapes).
export type PasskeyPurpose = 'registration' | 'authentication';
export interface PasskeyCredentialRecord {
  id: string; userId: string; credentialId: string; publicKey: string;
  counter: number; transports: string[] | null;
  name: string | null; deviceName: string | null; aaguid: string | null;
  deviceType: string | null; backedUp: boolean; backupEligible: boolean;
  publicKeyAlgorithm: number | null;
  lastUsedAt: string | null; createdAt: string; updatedAt: string;
}
export interface PasskeyChallengeRecord {
  id: string; userId: string | null; challenge: string; purpose: PasskeyPurpose;
  credentialId: string | null; expiresAt: string; usedAt: string | null; createdAt: string;
}
export type InvitationStatus = 'pending' | 'accepted' | 'expired' | 'revoked';
export interface InvitationRecord {
  id: string; workspaceId: string; email: string; role: WorkspaceRole;
  status: InvitationStatus; tokenHash: string; invitedById: string;
  expiresAt: string; acceptedAt: string | null; createdAt: string;
}
export interface WebhookEventRecord {
  id: string; workspaceId: string | null; integrationId: string | null; provider: RepoProvider;
  eventType: string; deliveryId: string; status: 'received' | 'processed' | 'failed' | 'ignored';
  payload: unknown; error: string | null; processedAt: string | null; createdAt: string;
}
// Phase 4: AI records. apiKeyEnc is AES-256-GCM ciphertext; it must never
// be serialized to clients (service maps to the public AiProvider shape).
export interface AiProviderRecord extends Omit<AiProvider, 'hasKey'> { apiKeyEnc: string | null }
export interface AiUsageRecord {
  id: string; workspaceId: string; userId: string | null; providerId: string | null;
  providerKind: AiProviderKind | null; modelName: string | null; feature: string;
  inputTokens: number; outputTokens: number; costUsd: number; latencyMs: number | null;
  createdAt: string;
}
export interface AiChunkRecord {
  id: string; workspaceId: string; documentId: string; documentTitle: string;
  chunkIndex: number; content: string; embeddingMethod: 'provider' | 'local-hash';
  embedding: number[];
  // Phase 10 (W7): embedding provenance (DocumentChunk.embeddingModel /
  // embeddingDimension). Optional for pre-Phase-10 rows/fixtures.
  embeddingModel?: string | null;
  embeddingDimension?: number | null;
}

// ---------------------------------------------------------------------------
// Phase 10 (W7): GitHub App installation mapping + chunk embeddings.
// Separate section by design (parallel workers add passkey/file sections).
// installationId/accountId are decimal STRINGS here (BigInt in Prisma;
// serialized explicitly in API JSON per docs/phase10-schema.md §2).
export type GithubInstallationStatus = 'ACTIVE' | 'SUSPENDED' | 'REMOVED';
export interface GithubInstallationRecord {
  id: string; workspaceId: string;
  /** GitHub numeric installation id, decimal string. Globally unique. */
  installationId: string;
  accountId: string | null;
  accountLogin: string;
  accountType: 'USER' | 'ORGANIZATION';
  permissions: Record<string, string>;
  events: string[];
  /** GitHub repository_selection: 'all' | 'selected' | null. */
  repositorySelection: string | null;
  status: GithubInstallationStatus;
  suspendedAt: string | null;
  removedAt: string | null;
  linkedById: string | null;
  linkedAt: string;
  lastEventAt: string | null;
  createdAt: string; updatedAt: string;
}
/** Repository row plus its GitHub App installation link (Phase 10 FK).
 *  The shared Repository shape is unchanged; this is the store-level row. */
export type RepositoryRecord = Repository & { githubInstallationId?: string | null };

/** One ChunkEmbedding row (pgvector table / in-memory mirror). */
export interface ChunkEmbeddingRecord {
  id: string; workspaceId: string; chunkId: string;
  embeddingModel: string;
  embeddingMethod: 'provider' | 'local-hash';
  dimension: number;
  embedding: number[];
  createdAt: string; updatedAt: string;
}
export interface ChunkAnnHit {
  chunkId: string; documentId: string; documentTitle: string;
  chunkIndex: number; content: string; cosine: number;
}
/** Where chunk vectors actually live. 'unavailable' = DATABASE_URL set
 *  but pgvector extension/table missing: callers keep the labelled
 *  Json/in-memory fallback and must not claim ANN retrieval. */
export type ChunkEmbeddingBackend = 'pgvector' | 'in-memory' | 'unavailable';
export type { AiCodeReview, AiConversation, AiDocument, AiFeatureModels, AiMessage, AiProjectDraft };

// Phase 6 business/collaboration entities share one typed repository
// surface; PrismaStore maps each kind to its real table (no JSON blob store).
export type BusinessEntityKind =
  | 'client' | 'contact' | 'lead' | 'opportunity' | 'proposal' | 'followUp'
  | 'plan' | 'subscription' | 'coupon' | 'invoice' | 'payment'
  | 'channel' | 'message' | 'messageReaction' | 'automation' | 'automationExecution';
export interface BusinessRecord { id: string; workspaceId: string; [key: string]: unknown }

// Phase 7 (mobile): Expo push device registration. `token` is globally
// unique; re-registering it under another user transfers ownership. The raw
// token must never be serialized to clients (service maps to a public shape).
export type PushPlatform = 'ios' | 'android' | 'web';
export interface PushDeviceRecord {
  id: string; userId: string; token: string; platform: PushPlatform;
  deviceName: string | null; lastSeenAt: string; createdAt: string; updatedAt: string;
}

export interface AuditRecord {
  id: string; workspaceId: string | null; actorId: string | null; action: string;
  entityType: string; entityId: string | null; metadata: Record<string, unknown>; createdAt: string;
}

// Phase 8 (platform / Super Admin): global feature flags (Prisma model
// FeatureFlag with workspaceId=null, present since the init migration — no
// new schema needed). The maintenance mode switch is the flag with key
// "maintenance_mode" (description holds the operator message shown to
// clients). Who changed a flag is recorded in the audit log, not on the row.
export interface FeatureFlagRecord {
  key: string; enabled: boolean; description: string;
  createdAt: string; updatedAt: string;
}
/** Metadata-only workspace row for the platform admin list (no tenant content). */
export interface PlatformWorkspaceRow {
  id: string; name: string; slug: string; planTier: string | null;
  memberCount: number; projectCount: number; createdAt: string;
}
export interface PlatformCounts {
  workspaces: number; users: number; projects: number;
  monitors: number; monitorsEnabled: number;
  automations: number; automationsActive: number;
}

// Phase 10 (W8): object-storage file metadata (Prisma StoredFile) and
// support tickets (Prisma SupportTicket). scanStatus 'unavailable' is the
// explicit no-scanner state — never reported as 'clean'. Prisma has no
// UNAVAILABLE enum value, so it persists as SKIPPED + scanDetails.status
// and is mapped back on read (see prisma-store.ts).
export type StoredFileScanStatus = 'pending' | 'clean' | 'infected' | 'failed' | 'skipped' | 'unavailable';
export type StoredFileProvider = 'local' | 's3' | 'r2' | 'minio';
export interface StoredFileRecord {
  id: string; workspaceId: string; storageKey: string; bucket: string | null;
  provider: StoredFileProvider; originalName: string | null; mimeType: string;
  sizeBytes: number; checksumSha256: string | null; uploadedById: string | null;
  scanStatus: StoredFileScanStatus; scannedAt: string | null;
  scanDetails: Record<string, unknown> | null; purpose: string | null;
  metadata: Record<string, unknown>; deletedAt: string | null;
  createdAt: string; updatedAt: string;
}

export type SupportTicketStatus = 'open' | 'in_progress' | 'waiting' | 'resolved' | 'closed';
export type SupportTicketPriority = 'low' | 'medium' | 'high' | 'urgent';
export interface SupportTicketRecord {
  id: string; workspaceId: string; requesterId: string; assigneeId: string | null;
  subject: string; body: string; status: SupportTicketStatus;
  priority: SupportTicketPriority; category: string | null; source: string;
  tags: string[]; firstResponseAt: string | null; lastReplyAt: string | null;
  slaDueAt: string | null; resolvedAt: string | null; closedAt: string | null;
  createdAt: string; updatedAt: string;
}

/** Phase 9 account deletion plan, decided by the service after password/MFA
 *  re-entry and the sole-owner policy check (409 there, never here). The
 *  store executes it atomically where the backend allows (one Prisma
 *  transaction; in-memory is single-process). */
export interface DeleteAccountPlan {
  /** Workspaces where the user is the only member: deleted with the account. */
  soleWorkspaceIds: string[];
  /** Workspaces the user owns (ownerId) where another owner member exists:
   *  ownership (ownerId) moves to that member before membership removal. */
  ownershipTransfers: Array<{ workspaceId: string; newOwnerId: string }>;
  /** Tombstone email replacing the real one (frees the real email). */
  anonymizedEmail: string;
  /** Real email, only so historical rows (login events, invitations, audit
   *  metadata) can be scrubbed of it. Never persisted by this operation. */
  originalEmail: string;
  at: string;
}
export interface DeleteAccountResult {
  deletedWorkspaces: number;
  removedMemberships: number;
  transferredWorkspaces: number;
  revokedSessions: number;
  deletedDevices: number;
}

/**
 * Repository boundary. Production implementation is PrismaStore
 * (PostgreSQL, selected when DATABASE_URL is set). InMemoryStore exists ONLY
 * so the API runs/tests locally without a database — data is lost on restart
 * and it must never be used for real tenants.
 */
/** Phase 10: result of the startup DB-role safety check (prisma-store). */
export interface DatabaseRoleCheck {
  role: string;
  isSuperuser: boolean;
  bypassRls: boolean;
  /** Tables in the public schema owned by the connecting role. */
  ownedTables: number;
  /** True only when RLS policies actually constrain this role. */
  safe: boolean;
  reasons: string[];
}

export interface Store {
  readonly kind: string;
  /** Postgres only: inspect the connecting role (owner/BYPASSRLS/superuser
   *  would silently defeat RLS). Absent on the in-memory store. */
  checkDatabaseRole?(): Promise<DatabaseRoleCheck>;
  createUser(u: UserRecord): Promise<void>;
  findUserByEmail(email: string): Promise<UserRecord | undefined>;
  findUserById(id: string): Promise<UserRecord | undefined>;
  /** Phase 9: persist auth fields (password, verification, lockout, TOTP). */
  updateUser(u: UserRecord): Promise<void>;
  createAuthToken(t: AuthTokenRecord): Promise<void>;
  findAuthTokenByHash(tokenHash: string): Promise<AuthTokenRecord | undefined>;
  updateAuthToken(t: AuthTokenRecord): Promise<void>;
  /** Invalidate outstanding tokens of one purpose (new request supersedes). */
  invalidateAuthTokens(userId: string, purpose: AuthTokenPurpose, at: string): Promise<number>;
  createLoginEvent(e: LoginEventRecord): Promise<void>;
  listLoginEvents(userId: string, limit: number): Promise<LoginEventRecord[]>;
  replaceRecoveryCodes(userId: string, codes: RecoveryCodeRecord[]): Promise<void>;
  listRecoveryCodes(userId: string): Promise<RecoveryCodeRecord[]>;
  updateRecoveryCode(c: RecoveryCodeRecord): Promise<void>;
  findOAuthAccount(provider: OAuthProviderName, providerAccountId: string): Promise<OAuthAccountRecord | undefined>;
  listOAuthAccounts(userId: string): Promise<OAuthAccountRecord[]>;
  createOAuthAccount(a: OAuthAccountRecord): Promise<void>;
  createAuthDelivery(d: AuthDeliveryRecord): Promise<void>;
  // Phase 10 passkeys. Challenge consumption is atomic single-use: it only
  // succeeds for an unused, unexpired challenge of the same purpose bound to
  // userId (or, when allowAnonymousUser, also an unbound discoverable-login
  // challenge). Returns the consumed row, or undefined on replay/expiry.
  createPasskeyChallenge(c: PasskeyChallengeRecord): Promise<void>;
  consumePasskeyChallenge(challenge: string, purpose: PasskeyPurpose, userId: string, allowAnonymousUser: boolean, at: string): Promise<PasskeyChallengeRecord | undefined>;
  /** Opportunistic cleanup of expired challenges (called on options). */
  prunePasskeyChallenges(at: string): Promise<number>;
  createPasskeyCredential(c: PasskeyCredentialRecord): Promise<void>;
  listPasskeyCredentials(userId: string): Promise<PasskeyCredentialRecord[]>;
  findPasskeyCredentialByCredentialId(credentialId: string): Promise<PasskeyCredentialRecord | undefined>;
  /** Delete only if owned by userId (revocation). */
  deletePasskeyCredential(userId: string, id: string): Promise<boolean>;
  /** Compare-and-swap on the stored counter so a replayed/cloned assertion
   *  racing the legitimate one cannot both succeed. False = lost the race. */
  updatePasskeyCredentialUse(id: string, expectedCounter: number, counter: number, backedUp: boolean, at: string): Promise<boolean>;
  listSessions(userId: string): Promise<SessionRecord[]>;
  findSessionById(id: string): Promise<SessionRecord | undefined>;
  /** Revoke all sessions except one family (the caller's current session). */
  revokeOtherSessions(userId: string, keepFamilyId: string, at: string): Promise<number>;
  createWorkspace(w: WorkspaceRecord, owner: MemberRecord): Promise<void>;
  findWorkspace(id: string): Promise<WorkspaceRecord | undefined>;
  listWorkspacesForUser(userId: string): Promise<Array<{ workspace: WorkspaceRecord; role: WorkspaceRole }>>;
  findMember(workspaceId: string, userId: string): Promise<MemberRecord | undefined>;
  listMembers(workspaceId: string): Promise<MemberRecord[]>;
  upsertMember(m: MemberRecord): Promise<void>;
  createProject(p: Project): Promise<void>;
  findProject(id: string): Promise<Project | undefined>;
  listProjects(workspaceId: string): Promise<Project[]>;
  updateProject(p: Project): Promise<void>;
  deleteProject(id: string): Promise<void>;
  createTask(t: Task): Promise<void>;
  findTask(id: string): Promise<Task | undefined>;
  listTasks(filter: { workspaceId?: string; projectId?: string }): Promise<Task[]>;
  updateTask(t: Task): Promise<void>;
  deleteTask(id: string): Promise<void>;
  createSession(s: SessionRecord): Promise<void>;
  findSessionByTokenHash(tokenHash: string): Promise<SessionRecord | undefined>;
  updateSession(s: SessionRecord): Promise<void>;
  revokeSessionFamily(familyId: string, at: string): Promise<number>;
  revokeAllSessions(userId: string, at: string): Promise<number>;
  createInvitation(i: InvitationRecord): Promise<void>;
  findInvitationByTokenHash(tokenHash: string): Promise<InvitationRecord | undefined>;
  listInvitations(workspaceId: string): Promise<InvitationRecord[]>;
  updateInvitation(i: InvitationRecord): Promise<void>;
  createAudit(a: AuditRecord): Promise<void>;
  listAudit(workspaceId: string, limit: number): Promise<AuditRecord[]>;
  // Phase 2: project management
  createSprint(s: Sprint): Promise<void>;
  findSprint(id: string): Promise<Sprint | undefined>;
  listSprints(projectId: string): Promise<Sprint[]>;
  updateSprint(s: Sprint): Promise<void>;
  deleteSprint(id: string): Promise<void>;
  createMilestone(m: Milestone): Promise<void>;
  findMilestone(id: string): Promise<Milestone | undefined>;
  listMilestones(projectId: string): Promise<Milestone[]>;
  updateMilestone(m: Milestone): Promise<void>;
  deleteMilestone(id: string): Promise<void>;
  createLabel(l: Label): Promise<void>;
  findLabel(id: string): Promise<Label | undefined>;
  listLabels(workspaceId: string): Promise<Label[]>;
  updateLabel(l: Label): Promise<void>;
  deleteLabel(id: string): Promise<void>;
  createComment(c: TaskComment): Promise<void>;
  findComment(id: string): Promise<TaskComment | undefined>;
  listComments(taskId: string): Promise<TaskComment[]>;
  deleteComment(id: string): Promise<void>;
  createDependency(d: TaskDependency): Promise<void>;
  listDependencies(taskId: string): Promise<TaskDependency[]>;
  listWorkspaceDependencies(workspaceId: string): Promise<TaskDependency[]>;
  deleteDependency(id: string): Promise<void>;
  createNotification(n: AppNotification): Promise<void>;
  listNotifications(userId: string, workspaceId: string, unreadOnly: boolean): Promise<AppNotification[]>;
  markNotificationRead(id: string, userId: string, at: string): Promise<boolean>;
  markAllNotificationsRead(userId: string, workspaceId: string, at: string): Promise<number>;
  // Phase 3: source-control integrations (read-only sync)
  upsertIntegration(i: Integration): Promise<Integration>;
  listIntegrations(workspaceId: string): Promise<Integration[]>;
  upsertRepository(r: RepositoryRecord): Promise<RepositoryRecord>;
  findRepository(id: string): Promise<RepositoryRecord | undefined>;
  listRepositories(workspaceId: string): Promise<RepositoryRecord[]>;
  findRepositoriesByFullName(provider: RepoProvider, fullName: string): Promise<RepositoryRecord[]>;
  updateRepository(r: RepositoryRecord): Promise<void>;
  deleteRepository(id: string): Promise<void>;
  upsertBranch(b: RepoBranch): Promise<void>;
  listBranches(repositoryId: string): Promise<RepoBranch[]>;
  upsertCommit(c: Omit<RepoCommit, 'taskIds'>): Promise<RepoCommit>;
  listCommits(repositoryId: string): Promise<RepoCommit[]>;
  linkCommitTask(commitId: string, taskId: string, workspaceId: string): Promise<boolean>;
  upsertPullRequest(pr: RepoPullRequest): Promise<void>;
  listPullRequests(repositoryId: string): Promise<RepoPullRequest[]>;
  upsertRepoIssue(i: RepoIssue): Promise<void>;
  listRepoIssues(repositoryId: string): Promise<RepoIssue[]>;
  upsertRelease(r: RepoRelease): Promise<void>;
  listReleases(repositoryId: string): Promise<RepoRelease[]>;
  upsertCheckRun(c: RepoCheckRun): Promise<void>;
  listCheckRuns(repositoryId: string): Promise<RepoCheckRun[]>;
  findWebhookEvent(provider: RepoProvider, deliveryId: string, workspaceId: string | null): Promise<WebhookEventRecord | undefined>;
  createWebhookEvent(e: WebhookEventRecord): Promise<void>;
  updateWebhookEvent(e: WebhookEventRecord): Promise<void>;
  // Phase 4: AI layer
  createAiProvider(p: AiProviderRecord): Promise<void>;
  findAiProvider(id: string): Promise<AiProviderRecord | undefined>;
  listAiProviders(workspaceId: string): Promise<AiProviderRecord[]>;
  updateAiProvider(p: AiProviderRecord): Promise<void>;
  deleteAiProvider(id: string): Promise<void>;
  createAiUsage(u: AiUsageRecord): Promise<void>;
  listAiUsage(workspaceId: string, sinceIso: string): Promise<AiUsageRecord[]>;
  createCodeReview(r: AiCodeReview): Promise<void>;
  findCodeReview(id: string): Promise<AiCodeReview | undefined>;
  listCodeReviews(workspaceId: string): Promise<AiCodeReview[]>;
  createProjectDraft(d: AiProjectDraft & { createdById: string }): Promise<void>;
  findProjectDraft(id: string): Promise<(AiProjectDraft & { createdById: string }) | undefined>;
  listProjectDrafts(workspaceId: string): Promise<Array<AiProjectDraft & { createdById: string }>>;
  updateProjectDraft(d: AiProjectDraft & { createdById: string }): Promise<void>;
  createAiDocument(d: AiDocument, chunks: AiChunkRecord[]): Promise<void>;
  findAiDocument(id: string): Promise<AiDocument | undefined>;
  listAiDocuments(workspaceId: string): Promise<AiDocument[]>;
  deleteAiDocument(id: string): Promise<void>;
  listAiChunks(workspaceId: string): Promise<AiChunkRecord[]>;
  createAiConversation(c: AiConversation): Promise<void>;
  findAiConversation(id: string): Promise<AiConversation | undefined>;
  listAiConversations(workspaceId: string, userId: string): Promise<AiConversation[]>;
  updateAiConversation(c: AiConversation): Promise<void>;
  createAiMessage(m: AiMessage): Promise<void>;
  listAiMessages(conversationId: string): Promise<AiMessage[]>;
  // Phase 5: security center + monitoring
  findWorkspaceBySlug(slug: string): Promise<WorkspaceRecord | undefined>;
  createSecurityScan(scan: SecurityScan, findings: SecurityFinding[]): Promise<void>;
  findSecurityScan(id: string): Promise<SecurityScan | undefined>;
  listSecurityScans(workspaceId: string): Promise<SecurityScan[]>;
  findSecurityFinding(id: string): Promise<SecurityFinding | undefined>;
  listSecurityFindings(workspaceId: string, filter: { status?: string; severity?: string; scanId?: string }): Promise<SecurityFinding[]>;
  updateSecurityFinding(f: SecurityFinding): Promise<void>;
  createMonitor(m: ApiMonitor): Promise<void>;
  findMonitor(id: string): Promise<ApiMonitor | undefined>;
  listMonitors(workspaceId: string): Promise<ApiMonitor[]>;
  listEnabledMonitors(): Promise<ApiMonitor[]>;
  updateMonitor(m: ApiMonitor): Promise<void>;
  deleteMonitor(id: string): Promise<void>;
  createMonitorCheck(c: MonitorCheck): Promise<void>;
  listMonitorChecks(monitorId: string, limit: number): Promise<MonitorCheck[]>;
  createIncident(i: Incident): Promise<void>;
  findOpenIncident(monitorId: string): Promise<Incident | undefined>;
  listIncidents(workspaceId: string): Promise<Incident[]>;
  updateIncident(i: Incident): Promise<void>;
  // Phase 6: CRM / billing / collaboration / automation entities
  putBusinessEntity(kind: BusinessEntityKind, record: BusinessRecord): Promise<void>;
  getBusinessEntity<T extends BusinessRecord>(kind: BusinessEntityKind, id: string): Promise<T | undefined>;
  listBusinessEntities<T extends BusinessRecord>(kind: BusinessEntityKind, workspaceId: string): Promise<T[]>;
  deleteBusinessEntity(kind: BusinessEntityKind, id: string): Promise<void>;
  // Phase 7: push device registration (upsert keyed by the unique token;
  // same token under a different user transfers ownership to that user)
  upsertPushDevice(d: PushDeviceRecord): Promise<PushDeviceRecord>;
  listPushDevices(userId: string): Promise<PushDeviceRecord[]>;
  /** Delete only if owned by userId; matches by device id or raw token. */
  deletePushDevice(userId: string, tokenOrId: string): Promise<boolean>;
  // Phase 8: platform / Super Admin + readiness
  /** Lightweight liveness probe of the backing store (SELECT 1 on Prisma). */
  ping(): Promise<void>;
  listFeatureFlags(): Promise<FeatureFlagRecord[]>;
  getFeatureFlag(key: string): Promise<FeatureFlagRecord | undefined>;
  upsertFeatureFlag(f: FeatureFlagRecord): Promise<FeatureFlagRecord>;
  deleteFeatureFlag(key: string): Promise<boolean>;
  /** Paginated metadata-only workspace list for platform admins. */
  platformWorkspaces(limit: number, offset: number): Promise<{ rows: PlatformWorkspaceRow[]; total: number }>;
  platformCounts(): Promise<PlatformCounts>;
  /** Audit rows for platform-admin actions (action prefix "admin."). */
  listAdminAudit(limit: number): Promise<AuditRecord[]>;
  /** Phase 9: execute an account deletion (see DeleteAccountPlan). Erases
   *  sessions/devices/auth tokens/recovery codes/OAuth links/login events,
   *  removes memberships, deletes sole-member workspaces, transfers
   *  ownership where planned, and anonymizes the user row into a tombstone
   *  (deletedAt set). Audit rows are retained with the email scrubbed. */
  deleteAccount(userId: string, plan: DeleteAccountPlan): Promise<DeleteAccountResult>;
  // Phase 10 (W7): GitHub App installation mapping. Callers gate
  // owner/admin (members:manage) before these; findByInstallationId is a
  // system-lane discovery lookup (webhook routing / 409 check) whose
  // result must never leak the owning workspace to another tenant.
  /** Insert; rejects when installationId is already bound (unique). */
  createGithubInstallation(r: GithubInstallationRecord): Promise<void>;
  findGithubInstallationByInstallationId(installationId: string): Promise<GithubInstallationRecord | undefined>;
  listGithubInstallations(workspaceId: string): Promise<GithubInstallationRecord[]>;
  updateGithubInstallation(r: GithubInstallationRecord): Promise<void>;
  /** Hard-unlink (owner/admin action). Webhook removal keeps a REMOVED
   *  row for audit instead — see updateGithubInstallation. */
  deleteGithubInstallation(id: string): Promise<void>;
  /** Null Repository.githubInstallationId for every repo of this
   *  installation row; returns how many were unlinked. */
  unlinkRepositoriesFromGithubInstallation(githubInstallationRowId: string): Promise<number>;
  listRepositoriesByGithubInstallation(githubInstallationRowId: string): Promise<RepositoryRecord[]>;
  // Phase 10 (W7): chunk embeddings (pgvector when available).
  chunkEmbeddingBackend(): Promise<ChunkEmbeddingBackend>;
  /** Upsert one vector; false when the backend/dimension cannot store it
   *  (caller keeps the labelled fallback, ingest never breaks). */
  upsertChunkEmbedding(r: ChunkEmbeddingRecord): Promise<boolean>;
  /** Tenant-aware ANN cosine search; null when ANN is unavailable
   *  (caller falls back to in-memory hybrid, labelled). */
  searchChunkEmbeddingsAnn(q: {
    workspaceId: string; embeddingModel: string; vector: number[]; limit: number;
  }): Promise<ChunkAnnHit[] | null>;
  // Phase 10 (W8): stored files + support tickets. Callers gate membership
  // (files) / platform-admin allowlist (admin ticket queue) before these;
  // by-id reads are checked against the gated workspaceId in the service.
  createStoredFile(f: StoredFileRecord): Promise<void>;
  findStoredFile(id: string): Promise<StoredFileRecord | undefined>;
  /** Non-deleted files of one workspace, newest first. */
  listStoredFiles(workspaceId: string): Promise<StoredFileRecord[]>;
  updateStoredFile(f: StoredFileRecord): Promise<void>;
  /** Quota usage: SUM(sizeBytes) of non-deleted files in the workspace. */
  storedFileUsageBytes(workspaceId: string): Promise<number>;
  createSupportTicket(t: SupportTicketRecord): Promise<void>;
  findSupportTicket(id: string): Promise<SupportTicketRecord | undefined>;
  /** Filter by workspace and/or status; newest first. Admin queue passes
   *  no workspaceId (platform lane); requester lists pass workspaceId. */
  listSupportTickets(filter: { workspaceId?: string; requesterId?: string; status?: SupportTicketStatus; limit?: number }): Promise<SupportTicketRecord[]>;
  updateSupportTicket(t: SupportTicketRecord): Promise<void>;
}

export class InMemoryStore implements Store {
  readonly kind = 'in-memory-dev';
  private users = new Map<string, UserRecord>();
  private workspaces = new Map<string, WorkspaceRecord>();
  private members: MemberRecord[] = [];
  private projects = new Map<string, Project>();
  private tasks = new Map<string, Task>();
  private sessions = new Map<string, SessionRecord>();
  private invitations = new Map<string, InvitationRecord>();
  private audit: AuditRecord[] = [];
  private sprints = new Map<string, Sprint>();
  private milestones = new Map<string, Milestone>();
  private labels = new Map<string, Label>();
  private comments = new Map<string, TaskComment>();
  private dependencies = new Map<string, TaskDependency>();
  private notifications = new Map<string, AppNotification>();
  private integrations = new Map<string, Integration>();
  private repositories = new Map<string, RepositoryRecord>();
  private branches = new Map<string, RepoBranch>();
  private commits = new Map<string, Omit<RepoCommit, 'taskIds'>>();
  private commitTaskLinks: Array<{ commitId: string; taskId: string; workspaceId: string }> = [];
  private pullRequests = new Map<string, RepoPullRequest>();
  private repoIssues = new Map<string, RepoIssue>();
  private releases = new Map<string, RepoRelease>();
  private checkRuns = new Map<string, RepoCheckRun>();
  private webhookEvents = new Map<string, WebhookEventRecord>();
  private aiProviders = new Map<string, AiProviderRecord>();
  private aiUsage: AiUsageRecord[] = [];
  private codeReviews = new Map<string, AiCodeReview>();
  private projectDrafts = new Map<string, AiProjectDraft & { createdById: string }>();
  private aiDocuments = new Map<string, AiDocument>();
  private aiChunks = new Map<string, AiChunkRecord>();
  private aiConversations = new Map<string, AiConversation>();
  private aiMessages = new Map<string, AiMessage>();
  private securityScans = new Map<string, SecurityScan>();
  private securityFindings = new Map<string, SecurityFinding>();
  private monitors = new Map<string, ApiMonitor>();
  private monitorChecks: MonitorCheck[] = [];
  private incidents = new Map<string, Incident>();
  private business = new Map<BusinessEntityKind, Map<string, BusinessRecord>>();
  private pushDevices = new Map<string, PushDeviceRecord>();
  private featureFlags = new Map<string, FeatureFlagRecord>();
  private authTokens = new Map<string, AuthTokenRecord>();
  private loginEvents: LoginEventRecord[] = [];
  private recoveryCodes = new Map<string, RecoveryCodeRecord>();
  private oauthAccounts = new Map<string, OAuthAccountRecord>();
  private authDeliveries: AuthDeliveryRecord[] = [];
  private passkeyCredentials = new Map<string, PasskeyCredentialRecord>();
  private passkeyChallenges = new Map<string, PasskeyChallengeRecord>();
  private storedFiles = new Map<string, StoredFileRecord>();
  private supportTickets = new Map<string, SupportTicketRecord>();
  // Phase 10 (W7) in-memory mirrors (dev/test only, like the rest).
  private githubInstallations = new Map<string, GithubInstallationRecord>();
  private chunkEmbeddings = new Map<string, ChunkEmbeddingRecord>();

  async createUser(u: UserRecord) { this.users.set(u.id, u); }
  async updateUser(u: UserRecord) { this.users.set(u.id, { ...u }); }
  async createAuthToken(t: AuthTokenRecord) { this.authTokens.set(t.id, { ...t }); }
  async findAuthTokenByHash(tokenHash: string) {
    const t = [...this.authTokens.values()].find((x) => x.tokenHash === tokenHash);
    return t ? { ...t } : undefined;
  }
  async updateAuthToken(t: AuthTokenRecord) { this.authTokens.set(t.id, { ...t }); }
  async invalidateAuthTokens(userId: string, purpose: AuthTokenPurpose, at: string) {
    let n = 0;
    for (const t of this.authTokens.values()) {
      if (t.userId === userId && t.purpose === purpose && !t.usedAt) { t.usedAt = at; n++; }
    }
    return n;
  }
  async createLoginEvent(e: LoginEventRecord) { this.loginEvents.push({ ...e }); }
  async listLoginEvents(userId: string, limit: number) {
    return this.loginEvents.filter((e) => e.userId === userId).slice(-limit).reverse().map((e) => ({ ...e }));
  }
  async replaceRecoveryCodes(userId: string, codes: RecoveryCodeRecord[]) {
    for (const [k, c] of [...this.recoveryCodes.entries()]) if (c.userId === userId) this.recoveryCodes.delete(k);
    for (const c of codes) this.recoveryCodes.set(c.id, { ...c });
  }
  async listRecoveryCodes(userId: string) {
    return [...this.recoveryCodes.values()].filter((c) => c.userId === userId).map((c) => ({ ...c }));
  }
  async updateRecoveryCode(c: RecoveryCodeRecord) { this.recoveryCodes.set(c.id, { ...c }); }
  async findOAuthAccount(provider: OAuthProviderName, providerAccountId: string) {
    const a = [...this.oauthAccounts.values()].find((x) => x.provider === provider && x.providerAccountId === providerAccountId);
    return a ? { ...a } : undefined;
  }
  async listOAuthAccounts(userId: string) {
    return [...this.oauthAccounts.values()].filter((a) => a.userId === userId).map((a) => ({ ...a }));
  }
  async createOAuthAccount(a: OAuthAccountRecord) { this.oauthAccounts.set(a.id, { ...a }); }
  async createAuthDelivery(d: AuthDeliveryRecord) { this.authDeliveries.push({ ...d }); }
  async createPasskeyChallenge(c: PasskeyChallengeRecord) { this.passkeyChallenges.set(c.id, { ...c }); }
  async consumePasskeyChallenge(challenge: string, purpose: PasskeyPurpose, userId: string, allowAnonymousUser: boolean, at: string) {
    // Single-threaded check-and-set: no await between check and mutation,
    // so concurrent consumes cannot both win (Prisma uses one UPDATE).
    const row = [...this.passkeyChallenges.values()].find((c) => c.challenge === challenge);
    if (!row || row.purpose !== purpose || row.usedAt) return undefined;
    if (new Date(row.expiresAt).getTime() <= new Date(at).getTime()) return undefined;
    if (row.userId !== userId && !(allowAnonymousUser && row.userId === null)) return undefined;
    row.usedAt = at;
    return { ...row };
  }
  async prunePasskeyChallenges(at: string) {
    let n = 0;
    for (const [k, c] of [...this.passkeyChallenges.entries()]) {
      if (new Date(c.expiresAt).getTime() <= new Date(at).getTime()) { this.passkeyChallenges.delete(k); n++; }
    }
    return n;
  }
  async createPasskeyCredential(c: PasskeyCredentialRecord) { this.passkeyCredentials.set(c.id, { ...c }); }
  async listPasskeyCredentials(userId: string) {
    return [...this.passkeyCredentials.values()].filter((c) => c.userId === userId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((c) => ({ ...c }));
  }
  async findPasskeyCredentialByCredentialId(credentialId: string) {
    const c = [...this.passkeyCredentials.values()].find((x) => x.credentialId === credentialId);
    return c ? { ...c } : undefined;
  }
  async deletePasskeyCredential(userId: string, id: string) {
    const c = this.passkeyCredentials.get(id);
    if (!c || c.userId !== userId) return false;
    this.passkeyCredentials.delete(id);
    return true;
  }
  async updatePasskeyCredentialUse(id: string, expectedCounter: number, counter: number, backedUp: boolean, at: string) {
    const c = this.passkeyCredentials.get(id);
    if (!c || c.counter !== expectedCounter) return false;
    c.counter = counter; c.backedUp = backedUp; c.lastUsedAt = at; c.updatedAt = at;
    return true;
  }
  async listSessions(userId: string) {
    return [...this.sessions.values()].filter((s) => s.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((s) => ({ ...s }));
  }
  async findSessionById(id: string) {
    const s = this.sessions.get(id);
    return s ? { ...s } : undefined;
  }
  async revokeOtherSessions(userId: string, keepFamilyId: string, at: string) {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.userId === userId && s.familyId !== keepFamilyId && !s.revokedAt && !s.rotatedAt) { s.revokedAt = at; n++; }
    }
    return n;
  }
  async findUserByEmail(email: string) { return [...this.users.values()].find((u) => u.email === email); }
  async findUserById(id: string) { return this.users.get(id); }
  async createWorkspace(w: WorkspaceRecord, owner: MemberRecord) { this.workspaces.set(w.id, w); this.members.push(owner); }
  async findWorkspace(id: string) { return this.workspaces.get(id); }
  async listWorkspacesForUser(userId: string) {
    return this.members.filter((m) => m.userId === userId)
      .map((m) => ({ workspace: this.workspaces.get(m.workspaceId)!, role: m.role }))
      .filter((x) => Boolean(x.workspace));
  }
  async findMember(workspaceId: string, userId: string) { return this.members.find((m) => m.workspaceId === workspaceId && m.userId === userId); }
  async listMembers(workspaceId: string) { return this.members.filter((m) => m.workspaceId === workspaceId); }
  async upsertMember(m: MemberRecord) {
    const i = this.members.findIndex((x) => x.workspaceId === m.workspaceId && x.userId === m.userId);
    if (i >= 0) this.members[i] = m; else this.members.push(m);
  }
  async createProject(p: Project) { this.projects.set(p.id, p); }
  async findProject(id: string) { return this.projects.get(id); }
  async listProjects(workspaceId: string) { return [...this.projects.values()].filter((p) => p.workspaceId === workspaceId); }
  async updateProject(p: Project) { this.projects.set(p.id, p); }
  async deleteProject(id: string) {
    this.projects.delete(id);
    for (const t of [...this.tasks.values()]) if (t.projectId === id) await this.deleteTask(t.id);
    for (const sp of [...this.sprints.values()]) if (sp.projectId === id) this.sprints.delete(sp.id);
    for (const m of [...this.milestones.values()]) if (m.projectId === id) this.milestones.delete(m.id);
  }
  async createTask(t: Task) { this.tasks.set(t.id, t); }
  async findTask(id: string) { return this.tasks.get(id); }
  async listTasks(f: { workspaceId?: string; projectId?: string }) {
    return [...this.tasks.values()].filter((t) =>
      (f.workspaceId === undefined || t.workspaceId === f.workspaceId) &&
      (f.projectId === undefined || t.projectId === f.projectId));
  }
  async updateTask(t: Task) { this.tasks.set(t.id, t); }
  async deleteTask(id: string) {
    this.tasks.delete(id);
    for (const c of [...this.comments.values()]) if (c.taskId === id) this.comments.delete(c.id);
    for (const d of [...this.dependencies.values()]) if (d.taskId === id || d.dependsOnId === id) this.dependencies.delete(d.id);
  }
  async createSession(s: SessionRecord) { this.sessions.set(s.id, s); }
  async findSessionByTokenHash(tokenHash: string) { return [...this.sessions.values()].find((s) => s.tokenHash === tokenHash); }
  async updateSession(s: SessionRecord) { this.sessions.set(s.id, s); }
  async revokeSessionFamily(familyId: string, at: string) {
    let n = 0;
    for (const s of this.sessions.values()) if (s.familyId === familyId && !s.revokedAt) { s.revokedAt = at; n++; }
    return n;
  }
  async revokeAllSessions(userId: string, at: string) {
    let n = 0;
    for (const s of this.sessions.values()) if (s.userId === userId && !s.revokedAt) { s.revokedAt = at; n++; }
    return n;
  }
  async createInvitation(i: InvitationRecord) { this.invitations.set(i.id, i); }
  async findInvitationByTokenHash(tokenHash: string) { return [...this.invitations.values()].find((i) => i.tokenHash === tokenHash); }
  async listInvitations(workspaceId: string) { return [...this.invitations.values()].filter((i) => i.workspaceId === workspaceId); }
  async updateInvitation(i: InvitationRecord) { this.invitations.set(i.id, i); }
  async createAudit(a: AuditRecord) { this.audit.push(a); }
  async listAudit(workspaceId: string, limit: number) {
    return this.audit.filter((a) => a.workspaceId === workspaceId).slice(-limit).reverse();
  }
  async createSprint(sp: Sprint) { this.sprints.set(sp.id, sp); }
  async findSprint(id: string) { return this.sprints.get(id); }
  async listSprints(projectId: string) { return [...this.sprints.values()].filter((x) => x.projectId === projectId); }
  async updateSprint(sp: Sprint) { this.sprints.set(sp.id, sp); }
  async deleteSprint(id: string) {
    this.sprints.delete(id);
    for (const t of this.tasks.values()) if (t.sprintId === id) t.sprintId = null;
  }
  async createMilestone(m: Milestone) { this.milestones.set(m.id, m); }
  async findMilestone(id: string) { return this.milestones.get(id); }
  async listMilestones(projectId: string) { return [...this.milestones.values()].filter((x) => x.projectId === projectId); }
  async updateMilestone(m: Milestone) { this.milestones.set(m.id, m); }
  async deleteMilestone(id: string) {
    this.milestones.delete(id);
    for (const t of this.tasks.values()) if (t.milestoneId === id) t.milestoneId = null;
  }
  async createLabel(l: Label) { this.labels.set(l.id, l); }
  async findLabel(id: string) { return this.labels.get(id); }
  async listLabels(workspaceId: string) { return [...this.labels.values()].filter((x) => x.workspaceId === workspaceId); }
  async updateLabel(l: Label) { this.labels.set(l.id, l); }
  async deleteLabel(id: string) {
    this.labels.delete(id);
    for (const t of this.tasks.values()) t.labelIds = t.labelIds.filter((x) => x !== id);
  }
  async createComment(c: TaskComment) { this.comments.set(c.id, c); }
  async findComment(id: string) { return this.comments.get(id); }
  async listComments(taskId: string) { return [...this.comments.values()].filter((c) => c.taskId === taskId); }
  async deleteComment(id: string) { this.comments.delete(id); }
  async createDependency(d: TaskDependency) { this.dependencies.set(d.id, d); }
  async listDependencies(taskId: string) { return [...this.dependencies.values()].filter((d) => d.taskId === taskId); }
  async listWorkspaceDependencies(workspaceId: string) { return [...this.dependencies.values()].filter((d) => d.workspaceId === workspaceId); }
  async deleteDependency(id: string) { this.dependencies.delete(id); }
  async createNotification(n: AppNotification) { this.notifications.set(n.id, n); }
  async listNotifications(userId: string, workspaceId: string, unreadOnly: boolean) {
    return [...this.notifications.values()]
      .filter((n) => n.userId === userId && n.workspaceId === workspaceId && (!unreadOnly || !n.readAt))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async markNotificationRead(id: string, userId: string, at: string) {
    const n = this.notifications.get(id);
    if (!n || n.userId !== userId) return false;
    if (!n.readAt) n.readAt = at;
    return true;
  }
  async markAllNotificationsRead(userId: string, workspaceId: string, at: string) {
    let count = 0;
    for (const n of this.notifications.values()) {
      if (n.userId === userId && n.workspaceId === workspaceId && !n.readAt) { n.readAt = at; count++; }
    }
    return count;
  }

  async upsertIntegration(i: Integration) {
    const existing = [...this.integrations.values()].find((x) => x.workspaceId === i.workspaceId && x.provider === i.provider && x.owner === i.owner);
    if (existing) { Object.assign(existing, { status: i.status, lastSyncedAt: i.lastSyncedAt, updatedAt: i.updatedAt }); return existing; }
    this.integrations.set(i.id, i); return i;
  }
  async listIntegrations(workspaceId: string) { return [...this.integrations.values()].filter((x) => x.workspaceId === workspaceId); }
  async upsertRepository(r: Repository) {
    const existing = [...this.repositories.values()].find((x) => x.workspaceId === r.workspaceId && x.provider === r.provider && x.externalId === r.externalId);
    if (existing) {
      const keepProject = existing.projectId;
      Object.assign(existing, r, { id: existing.id, projectId: r.projectId ?? keepProject, createdAt: existing.createdAt });
      return existing;
    }
    this.repositories.set(r.id, r); return r;
  }
  async findRepository(id: string) { return this.repositories.get(id); }
  async listRepositories(workspaceId: string) { return [...this.repositories.values()].filter((x) => x.workspaceId === workspaceId).sort((a, b) => b.stars - a.stars); }
  async findRepositoriesByFullName(provider: RepoProvider, fullName: string) {
    return [...this.repositories.values()].filter((x) => x.provider === provider && x.fullName.toLowerCase() === fullName.toLowerCase());
  }
  async updateRepository(r: Repository) { this.repositories.set(r.id, r); }
  async deleteRepository(id: string) {
    this.repositories.delete(id);
    for (const m of [this.branches, this.commits, this.pullRequests, this.repoIssues, this.releases, this.checkRuns] as Array<Map<string, { repositoryId: string }>>) {
      for (const [k, v] of [...m.entries()]) if (v.repositoryId === id) m.delete(k);
    }
  }
  async upsertBranch(b: RepoBranch) {
    const existing = [...this.branches.values()].find((x) => x.repositoryId === b.repositoryId && x.name === b.name);
    if (existing) Object.assign(existing, b, { id: existing.id }); else this.branches.set(b.id, b);
  }
  async listBranches(repositoryId: string) { return [...this.branches.values()].filter((x) => x.repositoryId === repositoryId); }
  async upsertCommit(c: Omit<RepoCommit, 'taskIds'>) {
    let existing = [...this.commits.values()].find((x) => x.repositoryId === c.repositoryId && x.sha === c.sha);
    if (existing) Object.assign(existing, c, { id: existing.id }); else { this.commits.set(c.id, c); existing = c; }
    return { ...existing, taskIds: this.commitTaskLinks.filter((l) => l.commitId === existing!.id).map((l) => l.taskId) };
  }
  async listCommits(repositoryId: string) {
    return [...this.commits.values()].filter((x) => x.repositoryId === repositoryId)
      .sort((a, b) => (b.committedAt ?? '').localeCompare(a.committedAt ?? ''))
      .map((c) => ({ ...c, taskIds: this.commitTaskLinks.filter((l) => l.commitId === c.id).map((l) => l.taskId) }));
  }
  async linkCommitTask(commitId: string, taskId: string, workspaceId: string) {
    if (this.commitTaskLinks.some((l) => l.commitId === commitId && l.taskId === taskId)) return false;
    this.commitTaskLinks.push({ commitId, taskId, workspaceId }); return true;
  }
  async upsertPullRequest(pr: RepoPullRequest) {
    const existing = [...this.pullRequests.values()].find((x) => x.repositoryId === pr.repositoryId && x.number === pr.number);
    if (existing) Object.assign(existing, pr, { id: existing.id }); else this.pullRequests.set(pr.id, pr);
  }
  async listPullRequests(repositoryId: string) { return [...this.pullRequests.values()].filter((x) => x.repositoryId === repositoryId).sort((a, b) => b.number - a.number); }
  async upsertRepoIssue(i: RepoIssue) {
    const existing = [...this.repoIssues.values()].find((x) => x.repositoryId === i.repositoryId && x.number === i.number);
    if (existing) Object.assign(existing, i, { id: existing.id }); else this.repoIssues.set(i.id, i);
  }
  async listRepoIssues(repositoryId: string) { return [...this.repoIssues.values()].filter((x) => x.repositoryId === repositoryId).sort((a, b) => b.number - a.number); }
  async upsertRelease(r: RepoRelease) {
    const existing = [...this.releases.values()].find((x) => x.repositoryId === r.repositoryId && x.externalId === r.externalId);
    if (existing) Object.assign(existing, r, { id: existing.id }); else this.releases.set(r.id, r);
  }
  async listReleases(repositoryId: string) { return [...this.releases.values()].filter((x) => x.repositoryId === repositoryId); }
  async upsertCheckRun(c: RepoCheckRun) {
    const existing = [...this.checkRuns.values()].find((x) => x.repositoryId === c.repositoryId && x.externalId === c.externalId);
    if (existing) Object.assign(existing, c, { id: existing.id }); else this.checkRuns.set(c.id, c);
  }
  async listCheckRuns(repositoryId: string) { return [...this.checkRuns.values()].filter((x) => x.repositoryId === repositoryId); }
  async findWebhookEvent(provider: RepoProvider, deliveryId: string, workspaceId: string | null) {
    return [...this.webhookEvents.values()].find((x) => x.provider === provider && x.deliveryId === deliveryId && x.workspaceId === workspaceId);
  }
  async createWebhookEvent(e: WebhookEventRecord) { this.webhookEvents.set(e.id, e); }
  async updateWebhookEvent(e: WebhookEventRecord) { this.webhookEvents.set(e.id, e); }

  async createAiProvider(p: AiProviderRecord) { this.aiProviders.set(p.id, p); }
  async findAiProvider(id: string) { return this.aiProviders.get(id); }
  async listAiProviders(workspaceId: string) { return [...this.aiProviders.values()].filter((x) => x.workspaceId === workspaceId); }
  async updateAiProvider(p: AiProviderRecord) { this.aiProviders.set(p.id, p); }
  async deleteAiProvider(id: string) { this.aiProviders.delete(id); }
  async createAiUsage(u: AiUsageRecord) { this.aiUsage.push(u); }
  async listAiUsage(workspaceId: string, sinceIso: string) {
    return this.aiUsage.filter((u) => u.workspaceId === workspaceId && u.createdAt >= sinceIso);
  }
  async createCodeReview(r: AiCodeReview) { this.codeReviews.set(r.id, r); }
  async findCodeReview(id: string) { return this.codeReviews.get(id); }
  async listCodeReviews(workspaceId: string) {
    return [...this.codeReviews.values()].filter((x) => x.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async createProjectDraft(d: AiProjectDraft & { createdById: string }) { this.projectDrafts.set(d.id, d); }
  async findProjectDraft(id: string) { return this.projectDrafts.get(id); }
  async listProjectDrafts(workspaceId: string) {
    return [...this.projectDrafts.values()].filter((x) => x.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async updateProjectDraft(d: AiProjectDraft & { createdById: string }) { this.projectDrafts.set(d.id, d); }
  async createAiDocument(d: AiDocument, chunks: AiChunkRecord[]) {
    this.aiDocuments.set(d.id, d);
    for (const c of chunks) this.aiChunks.set(c.id, c);
  }
  async findAiDocument(id: string) { return this.aiDocuments.get(id); }
  async listAiDocuments(workspaceId: string) {
    return [...this.aiDocuments.values()].filter((x) => x.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async deleteAiDocument(id: string) {
    this.aiDocuments.delete(id);
    for (const [k, c] of [...this.aiChunks.entries()]) {
      if (c.documentId === id) {
        this.aiChunks.delete(k);
        for (const [ek, e] of [...this.chunkEmbeddings.entries()]) {
          if (e.chunkId === k) this.chunkEmbeddings.delete(ek);
        }
      }
    }
  }
  async listAiChunks(workspaceId: string) { return [...this.aiChunks.values()].filter((x) => x.workspaceId === workspaceId); }
  async createAiConversation(c: AiConversation) { this.aiConversations.set(c.id, c); }
  async findAiConversation(id: string) { return this.aiConversations.get(id); }
  async listAiConversations(workspaceId: string, userId: string) {
    return [...this.aiConversations.values()].filter((x) => x.workspaceId === workspaceId && x.userId === userId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async updateAiConversation(c: AiConversation) { this.aiConversations.set(c.id, c); }
  async createAiMessage(m: AiMessage) { this.aiMessages.set(m.id, m); }
  async listAiMessages(conversationId: string) {
    return [...this.aiMessages.values()].filter((x) => x.conversationId === conversationId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async findWorkspaceBySlug(slug: string) { return [...this.workspaces.values()].find((w) => w.slug === slug); }
  async createSecurityScan(scan: SecurityScan, findings: SecurityFinding[]) {
    this.securityScans.set(scan.id, scan);
    for (const f of findings) this.securityFindings.set(f.id, f);
  }
  async findSecurityScan(id: string) { return this.securityScans.get(id); }
  async listSecurityScans(workspaceId: string) {
    return [...this.securityScans.values()].filter((x) => x.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async findSecurityFinding(id: string) { return this.securityFindings.get(id); }
  async listSecurityFindings(workspaceId: string, filter: { status?: string; severity?: string; scanId?: string }) {
    const order: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
    return [...this.securityFindings.values()]
      .filter((f) => f.workspaceId === workspaceId &&
        (!filter.status || f.status === filter.status) &&
        (!filter.severity || f.severity === filter.severity) &&
        (!filter.scanId || f.scanId === filter.scanId))
      .sort((a, b) => (order[a.severity] - order[b.severity]) || b.createdAt.localeCompare(a.createdAt));
  }
  async updateSecurityFinding(f: SecurityFinding) { this.securityFindings.set(f.id, f); }
  async createMonitor(m: ApiMonitor) { this.monitors.set(m.id, m); }
  async findMonitor(id: string) { return this.monitors.get(id); }
  async listMonitors(workspaceId: string) {
    return [...this.monitors.values()].filter((x) => x.workspaceId === workspaceId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  async listEnabledMonitors() { return [...this.monitors.values()].filter((x) => x.enabled); }
  async updateMonitor(m: ApiMonitor) { this.monitors.set(m.id, m); }
  async deleteMonitor(id: string) {
    this.monitors.delete(id);
    this.monitorChecks = this.monitorChecks.filter((c) => c.monitorId !== id);
    for (const i of this.incidents.values()) if (i.monitorId === id) i.monitorId = null;
  }
  async createMonitorCheck(c: MonitorCheck) { this.monitorChecks.push(c); }
  async listMonitorChecks(monitorId: string, limit: number) {
    return this.monitorChecks.filter((c) => c.monitorId === monitorId).slice(-limit).reverse();
  }
  async createIncident(i: Incident) { this.incidents.set(i.id, i); }
  async findOpenIncident(monitorId: string) {
    return [...this.incidents.values()].find((i) => i.monitorId === monitorId && i.status === 'open');
  }
  async listIncidents(workspaceId: string) {
    return [...this.incidents.values()].filter((x) => x.workspaceId === workspaceId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
  async updateIncident(i: Incident) { this.incidents.set(i.id, i); }

  async putBusinessEntity(kind: BusinessEntityKind, record: BusinessRecord) {
    if (!this.business.has(kind)) this.business.set(kind, new Map());
    this.business.get(kind)!.set(record.id, structuredClone(record));
  }
  async getBusinessEntity<T extends BusinessRecord>(kind: BusinessEntityKind, id: string) {
    const r = this.business.get(kind)?.get(id);
    return r ? structuredClone(r) as T : undefined;
  }
  async listBusinessEntities<T extends BusinessRecord>(kind: BusinessEntityKind, workspaceId: string) {
    return [...(this.business.get(kind)?.values() ?? [])]
      .filter((r) => r.workspaceId === workspaceId)
      .map((r) => structuredClone(r) as T);
  }
  async deleteBusinessEntity(kind: BusinessEntityKind, id: string) {
    this.business.get(kind)?.delete(id);
  }

  async upsertPushDevice(d: PushDeviceRecord) {
    const existing = [...this.pushDevices.values()].find((x) => x.token === d.token);
    if (existing) {
      // Same token: refresh platform/name/lastSeen and transfer ownership
      // to the registering user; id and createdAt are preserved.
      Object.assign(existing, {
        userId: d.userId, platform: d.platform, deviceName: d.deviceName,
        lastSeenAt: d.lastSeenAt, updatedAt: d.updatedAt,
      });
      return { ...existing };
    }
    this.pushDevices.set(d.id, { ...d });
    return { ...d };
  }
  async listPushDevices(userId: string) {
    return [...this.pushDevices.values()]
      .filter((x) => x.userId === userId)
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .map((x) => ({ ...x }));
  }
  async deletePushDevice(userId: string, tokenOrId: string) {
    const device = [...this.pushDevices.values()]
      .find((x) => x.userId === userId && (x.id === tokenOrId || x.token === tokenOrId));
    if (!device) return false;
    this.pushDevices.delete(device.id);
    return true;
  }

  // Phase 8: platform / Super Admin. In-memory has no external dependency
  // to probe; readiness reports the store kind honestly instead.
  async ping() { /* no-op: process-local store */ }
  async listFeatureFlags() {
    return [...this.featureFlags.values()]
      .sort((a, b) => a.key.localeCompare(b.key)).map((f) => ({ ...f }));
  }
  async getFeatureFlag(key: string) {
    const f = this.featureFlags.get(key);
    return f ? { ...f } : undefined;
  }
  async upsertFeatureFlag(f: FeatureFlagRecord) {
    const existing = this.featureFlags.get(f.key);
    const row = existing ? { ...f, createdAt: existing.createdAt } : { ...f };
    this.featureFlags.set(f.key, row);
    return { ...row };
  }
  async deleteFeatureFlag(key: string) { return this.featureFlags.delete(key); }
  async platformWorkspaces(limit: number, offset: number) {
    const all = [...this.workspaces.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const rows = all.slice(offset, offset + limit).map((w) => ({
      id: w.id, name: w.name, slug: w.slug, planTier: null,
      memberCount: this.members.filter((m) => m.workspaceId === w.id).length,
      projectCount: [...this.projects.values()].filter((p) => p.workspaceId === w.id).length,
      createdAt: w.createdAt,
    }));
    return { rows, total: all.length };
  }
  async platformCounts(): Promise<PlatformCounts> {
    const automations = [...(this.business.get('automation')?.values() ?? [])];
    return {
      workspaces: this.workspaces.size,
      users: [...this.users.values()].filter((u) => !u.deletedAt).length,
      projects: this.projects.size,
      monitors: this.monitors.size,
      monitorsEnabled: [...this.monitors.values()].filter((m) => m.enabled).length,
      automations: automations.length,
      automationsActive: automations.filter((a) => a.status === 'active').length,
    };
  }
  async listAdminAudit(limit: number) {
    return this.audit.filter((a) => a.action.startsWith('admin.')).slice(-limit).reverse();
  }

  // Phase 10 (W8): stored files + support tickets (in-memory mirror).
  async createStoredFile(f: StoredFileRecord) { this.storedFiles.set(f.id, structuredClone(f)); }
  async findStoredFile(id: string) {
    const f = this.storedFiles.get(id);
    return f ? structuredClone(f) : undefined;
  }
  async listStoredFiles(workspaceId: string) {
    return [...this.storedFiles.values()]
      .filter((f) => f.workspaceId === workspaceId && !f.deletedAt)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((f) => structuredClone(f));
  }
  async updateStoredFile(f: StoredFileRecord) { this.storedFiles.set(f.id, structuredClone(f)); }
  async storedFileUsageBytes(workspaceId: string) {
    return [...this.storedFiles.values()]
      .filter((f) => f.workspaceId === workspaceId && !f.deletedAt)
      .reduce((sum, f) => sum + f.sizeBytes, 0);
  }
  async createSupportTicket(t: SupportTicketRecord) { this.supportTickets.set(t.id, structuredClone(t)); }
  async findSupportTicket(id: string) {
    const t = this.supportTickets.get(id);
    return t ? structuredClone(t) : undefined;
  }
  async listSupportTickets(filter: { workspaceId?: string; requesterId?: string; status?: SupportTicketStatus; limit?: number }) {
    return [...this.supportTickets.values()]
      .filter((t) => (!filter.workspaceId || t.workspaceId === filter.workspaceId)
        && (!filter.requesterId || t.requesterId === filter.requesterId)
        && (!filter.status || t.status === filter.status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, filter.limit ?? 100)
      .map((t) => structuredClone(t));
  }
  async updateSupportTicket(t: SupportTicketRecord) { this.supportTickets.set(t.id, structuredClone(t)); }

  /** Phase 9 account deletion (in-memory mirror of the Prisma transaction). */
  async deleteAccount(userId: string, plan: DeleteAccountPlan): Promise<DeleteAccountResult> {
    const sole = new Set(plan.soleWorkspaceIds);
    const membershipsBefore = this.members.filter((m) => m.userId === userId).length;
    // Personal credentials / devices / history: erased outright.
    let revokedSessions = 0;
    for (const [k, s] of [...this.sessions.entries()]) {
      if (s.userId === userId) { if (!s.revokedAt) revokedSessions++; this.sessions.delete(k); }
    }
    let deletedDevices = 0;
    for (const [k, d] of [...this.pushDevices.entries()]) {
      if (d.userId === userId) { deletedDevices++; this.pushDevices.delete(k); }
    }
    for (const [k, t] of [...this.authTokens.entries()]) if (t.userId === userId) this.authTokens.delete(k);
    for (const [k, c] of [...this.recoveryCodes.entries()]) if (c.userId === userId) this.recoveryCodes.delete(k);
    for (const [k, a] of [...this.oauthAccounts.entries()]) if (a.userId === userId) this.oauthAccounts.delete(k);
    for (const [k, c] of [...this.passkeyCredentials.entries()]) if (c.userId === userId) this.passkeyCredentials.delete(k);
    for (const [k, c] of [...this.passkeyChallenges.entries()]) if (c.userId === userId) this.passkeyChallenges.delete(k);
    this.loginEvents = this.loginEvents.filter((e) => e.userId !== userId && e.email !== plan.originalEmail);
    this.authDeliveries = this.authDeliveries.filter((d) => d.userId !== userId);
    for (const [k, n] of [...this.notifications.entries()]) if (n.userId === userId) this.notifications.delete(k);
    // Invitations the user sent (any remaining workspace) or received by
    // email must not outlive the account (token hashes included).
    for (const [k, i] of [...this.invitations.entries()]) {
      if (i.invitedById === userId || i.email === plan.originalEmail) this.invitations.delete(k);
    }
    // Sole-member workspaces: purge every tenant-scoped collection.
    for (const wsId of sole) this.purgeWorkspace(wsId);
    // Ownership transfers, then membership removal everywhere else.
    let transferredWorkspaces = 0;
    for (const tr of plan.ownershipTransfers) {
      const ws = this.workspaces.get(tr.workspaceId);
      if (ws && ws.ownerId === userId) { ws.ownerId = tr.newOwnerId; transferredWorkspaces++; }
    }
    this.members = this.members.filter((m) => m.userId !== userId);
    const removedMemberships = membershipsBefore - sole.size;
    // Shared-workspace traces: unassign tasks, drop the user's private AI
    // conversations, pseudonymize chat author names; authored content
    // itself stays (tombstone actor), as documented in the policy.
    for (const t of this.tasks.values()) if (t.assigneeId === userId) t.assigneeId = null;
    for (const c of this.comments.values()) if (c.authorId === userId) c.authorName = 'Deleted user';
    // Phase 10 (W8): mirror Prisma — own tickets erased, assignments and
    // file-uploader links nulled (shared-workspace files stay).
    for (const [k, t] of [...this.supportTickets.entries()]) {
      if (t.requesterId === userId) this.supportTickets.delete(k);
      else if (t.assigneeId === userId) t.assigneeId = null;
    }
    for (const f of this.storedFiles.values()) if (f.uploadedById === userId) f.uploadedById = null;
    for (const [k, c] of [...this.aiConversations.entries()]) {
      if (c.userId === userId) {
        this.aiConversations.delete(k);
        for (const [mk, m] of [...this.aiMessages.entries()]) if (m.conversationId === k) this.aiMessages.delete(mk);
      }
    }
    for (const u of this.aiUsage) if (u.userId === userId) u.userId = null;
    for (const map of this.business.values()) {
      for (const rec of map.values()) {
        if (rec.authorId === userId && typeof rec.authorName === 'string') rec.authorName = 'Deleted user';
        if (rec.ownerId === userId) rec.ownerId = null;
      }
    }
    // Audit log: retained (append-only), workspace link nulled for deleted
    // workspaces (mirrors Prisma onDelete: SetNull), email scrubbed.
    const scrub = (v: unknown): unknown => {
      if (typeof v === 'string') return v.split(plan.originalEmail).join(plan.anonymizedEmail);
      if (Array.isArray(v)) return v.map(scrub);
      if (v && typeof v === 'object') {
        return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, scrub(x)]));
      }
      return v;
    };
    for (const a of this.audit) {
      if (a.workspaceId && sole.has(a.workspaceId)) a.workspaceId = null;
      a.metadata = scrub(a.metadata) as Record<string, unknown>;
    }
    // Tombstone: identity erased, email freed, login impossible.
    const user = this.users.get(userId);
    if (user) {
      Object.assign(user, {
        email: plan.anonymizedEmail, name: 'Deleted user', passwordHash: '',
        emailVerifiedAt: null, failedLoginCount: 0, lockoutLevel: 0,
        lockedUntil: null, totpSecretEnc: null, totpEnabledAt: null,
        lastLoginAt: null, deletedAt: plan.at,
      });
    }
    return {
      deletedWorkspaces: sole.size,
      removedMemberships: Math.max(0, removedMemberships),
      transferredWorkspaces, revokedSessions, deletedDevices,
    };
  }

  // Phase 10 (W7): GitHub installation mapping + chunk embeddings
  // (in-memory mirror; PrismaStore is the production implementation).
  async createGithubInstallation(r: GithubInstallationRecord) {
    if ([...this.githubInstallations.values()].some((x) => x.installationId === r.installationId)) {
      throw new Error('github_installation_already_linked');
    }
    this.githubInstallations.set(r.id, structuredClone(r));
  }
  async findGithubInstallationByInstallationId(installationId: string) {
    const r = [...this.githubInstallations.values()].find((x) => x.installationId === installationId);
    return r ? structuredClone(r) : undefined;
  }
  async listGithubInstallations(workspaceId: string) {
    return [...this.githubInstallations.values()]
      .filter((x) => x.workspaceId === workspaceId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((r) => structuredClone(r));
  }
  async updateGithubInstallation(r: GithubInstallationRecord) {
    this.githubInstallations.set(r.id, structuredClone(r));
  }
  async deleteGithubInstallation(id: string) {
    this.githubInstallations.delete(id);
    await this.unlinkRepositoriesFromGithubInstallation(id);
  }
  async unlinkRepositoriesFromGithubInstallation(githubInstallationRowId: string) {
    let n = 0;
    for (const repo of this.repositories.values()) {
      if (repo.githubInstallationId === githubInstallationRowId) {
        repo.githubInstallationId = null; n += 1;
      }
    }
    return n;
  }
  async listRepositoriesByGithubInstallation(githubInstallationRowId: string) {
    return [...this.repositories.values()]
      .filter((x) => x.githubInstallationId === githubInstallationRowId)
      .map((r) => ({ ...r }));
  }
  async chunkEmbeddingBackend(): Promise<ChunkEmbeddingBackend> { return 'in-memory'; }
  async upsertChunkEmbedding(r: ChunkEmbeddingRecord) {
    const existing = [...this.chunkEmbeddings.values()]
      .find((x) => x.chunkId === r.chunkId && x.embeddingModel === r.embeddingModel);
    if (existing) {
      Object.assign(existing, structuredClone(r), { id: existing.id, createdAt: existing.createdAt });
    } else {
      this.chunkEmbeddings.set(r.id, structuredClone(r));
    }
    return true;
  }
  async searchChunkEmbeddingsAnn(q: {
    workspaceId: string; embeddingModel: string; vector: number[]; limit: number;
  }): Promise<ChunkAnnHit[] | null> {
    // In-memory cosine mirror of the pgvector ANN query: same tenant +
    // model predicates. Backend is reported as 'in-memory' so callers
    // label it honestly (this is NOT pgvector).
    const norm = (v: number[]) => Math.sqrt(v.reduce((a, x) => a + x * x, 0));
    const qn = norm(q.vector);
    if (!qn) return [];
    const hits: ChunkAnnHit[] = [];
    for (const e of this.chunkEmbeddings.values()) {
      if (e.workspaceId !== q.workspaceId || e.embeddingModel !== q.embeddingModel) continue;
      if (e.embedding.length !== q.vector.length) continue;
      const chunk = this.aiChunks.get(e.chunkId);
      if (!chunk || chunk.workspaceId !== q.workspaceId) continue;
      const en = norm(e.embedding);
      if (!en) continue;
      const dot = e.embedding.reduce((a, x, i) => a + x * q.vector[i], 0);
      hits.push({
        chunkId: chunk.id, documentId: chunk.documentId,
        documentTitle: chunk.documentTitle, chunkIndex: chunk.chunkIndex,
        content: chunk.content, cosine: dot / (en * qn),
      });
    }
    return hits.sort((a, b) => b.cosine - a.cosine).slice(0, q.limit);
  }

  private purgeWorkspace(wsId: string) {
    const drop = <T extends { workspaceId: string | null }>(map: Map<string, T>) => {
      for (const [k, v] of [...map.entries()]) if (v.workspaceId === wsId) map.delete(k);
    };
    const repoIds = new Set([...this.repositories.values()].filter((r) => r.workspaceId === wsId).map((r) => r.id));
    const monitorIds = new Set([...this.monitors.values()].filter((m) => m.workspaceId === wsId).map((m) => m.id));
    const conversationIds = new Set([...this.aiConversations.values()].filter((c) => c.workspaceId === wsId).map((c) => c.id));
    drop(this.projects); drop(this.tasks); drop(this.sprints); drop(this.milestones);
    drop(this.labels); drop(this.comments); drop(this.dependencies); drop(this.notifications);
    drop(this.integrations); drop(this.repositories); drop(this.webhookEvents);
    drop(this.aiProviders); drop(this.codeReviews); drop(this.projectDrafts);
    drop(this.aiDocuments); drop(this.aiChunks); drop(this.aiConversations);
    drop(this.securityScans); drop(this.securityFindings); drop(this.monitors); drop(this.incidents);
    drop(this.invitations); drop(this.storedFiles); drop(this.supportTickets);
    drop(this.githubInstallations); drop(this.chunkEmbeddings);
    for (const map of [this.branches, this.commits, this.pullRequests, this.repoIssues, this.releases, this.checkRuns] as Array<Map<string, { repositoryId: string }>>) {
      for (const [k, v] of [...map.entries()]) if (repoIds.has(v.repositoryId)) map.delete(k);
    }
    this.commitTaskLinks = this.commitTaskLinks.filter((l) => l.workspaceId !== wsId);
    this.monitorChecks = this.monitorChecks.filter((c) => !monitorIds.has(c.monitorId));
    for (const [k, m] of [...this.aiMessages.entries()]) {
      if (conversationIds.has(m.conversationId) || (m as { workspaceId?: string }).workspaceId === wsId) this.aiMessages.delete(k);
    }
    this.aiUsage = this.aiUsage.filter((u) => u.workspaceId !== wsId);
    for (const map of this.business.values()) {
      for (const [k, rec] of [...map.entries()]) if (rec.workspaceId === wsId) map.delete(k);
    }
    this.members = this.members.filter((m) => m.workspaceId !== wsId);
    this.workspaces.delete(wsId);
  }
}
