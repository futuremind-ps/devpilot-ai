/** Shared contracts between DevPilot AI web, api and (later) mobile. */

export type WorkspaceRole = 'owner' | 'admin' | 'member' | 'viewer' | 'client';
export type ProjectStatus = 'active' | 'on_hold' | 'completed' | 'archived';
export type TaskStatus = 'todo' | 'in_progress' | 'in_review' | 'done';
export type TaskPriority = 'low' | 'medium' | 'high' | 'critical';
export type SprintStatus = 'planned' | 'active' | 'completed' | 'cancelled';
export type MilestoneStatus = 'open' | 'completed' | 'missed';
export type NotificationType = 'task_assigned' | 'task_comment' | 'task_status_changed' | 'mention' | 'invitation' | 'system' | 'security_alert' | 'incident' | 'message' | 'automation' | 'billing' | 'crm';

/** Permission matrix enforced in the API (never only by hiding UI buttons). */
export const ROLE_PERMISSIONS: Record<WorkspaceRole, readonly string[]> = {
  owner: ['workspace:read', 'workspace:update', 'workspace:delete', 'members:manage', 'project:read', 'project:write', 'project:delete', 'task:read', 'task:write', 'task:delete', 'repo:read', 'repo:write', 'ai:read', 'ai:write', 'ai:manage', 'security:read', 'security:write', 'monitor:read', 'monitor:write', 'crm:read', 'crm:write', 'billing:read', 'billing:write', 'chat:read', 'chat:write', 'automation:read', 'automation:write', 'reports:read'],
  admin: ['workspace:read', 'workspace:update', 'members:manage', 'project:read', 'project:write', 'project:delete', 'task:read', 'task:write', 'task:delete', 'repo:read', 'repo:write', 'ai:read', 'ai:write', 'ai:manage', 'security:read', 'security:write', 'monitor:read', 'monitor:write', 'crm:read', 'crm:write', 'billing:read', 'billing:write', 'chat:read', 'chat:write', 'automation:read', 'automation:write', 'reports:read'],
  member: ['workspace:read', 'project:read', 'project:write', 'task:read', 'task:write', 'repo:read', 'repo:write', 'ai:read', 'ai:write', 'security:read', 'security:write', 'monitor:read', 'monitor:write', 'crm:read', 'crm:write', 'billing:read', 'chat:read', 'chat:write', 'automation:read', 'reports:read'],
  viewer: ['workspace:read', 'project:read', 'task:read', 'repo:read', 'ai:read', 'security:read', 'monitor:read', 'crm:read', 'billing:read', 'chat:read', 'automation:read', 'reports:read'],
  // Client-portal role: no internal project/task/repo/ai/security access at
  // all; only the portal endpoints (which re-check client linkage) apply.
  client: ['portal:read', 'portal:write'],
};

export function hasPermission(role: WorkspaceRole, permission: string): boolean {
  return ROLE_PERMISSIONS[role]?.includes(permission) ?? false;
}

export interface PublicUser { id: string; email: string; name: string; createdAt: string }
export interface Workspace { id: string; name: string; slug: string; ownerId: string; role: WorkspaceRole; createdAt: string }
export interface Project { id: string; workspaceId: string; clientId: string | null; name: string; description: string; status: ProjectStatus; createdBy: string; createdAt: string; updatedAt: string }
export interface Task {
  id: string; workspaceId: string; projectId: string; title: string; description: string;
  status: TaskStatus; priority: TaskPriority; assigneeId: string | null; createdBy: string;
  sprintId: string | null; milestoneId: string | null; dueDate: string | null;
  /** Kanban ordering within a status column (fractional indexing). */
  position: number;
  /** Optimistic-concurrency version; incremented on every update/move. */
  version: number;
  labelIds: string[];
  /** Phase 6: visible in the client portal when true. */
  clientVisible: boolean;
  createdAt: string; updatedAt: string;
}
export interface Sprint {
  id: string; workspaceId: string; projectId: string; name: string; goal: string;
  status: SprintStatus; startDate: string | null; endDate: string | null;
  createdAt: string; updatedAt: string;
}
export interface Milestone {
  id: string; workspaceId: string; projectId: string; name: string; description: string;
  status: MilestoneStatus; dueDate: string | null;
  clientApprovedAt: string | null; clientApprovedById: string | null;
  createdAt: string; updatedAt: string;
}
export interface Label {
  id: string; workspaceId: string; name: string; color: string;
  createdAt: string; updatedAt: string;
}
export interface TaskComment {
  id: string; workspaceId: string; taskId: string; authorId: string; authorName: string;
  body: string; createdAt: string; updatedAt: string;
}
export interface TaskDependency {
  id: string; workspaceId: string; taskId: string; dependsOnId: string; createdAt: string;
}
export interface AppNotification {
  id: string; workspaceId: string; userId: string; type: NotificationType;
  title: string; body: string; entityType: string | null; entityId: string | null;
  readAt: string | null; createdAt: string;
}
export interface ApiError { error: { code: string; message: string } }

// Phase 3: source-control integrations (read-only sync from GitHub/GitLab)
export type RepoProvider = 'github' | 'gitlab';
export type CiStatus = 'success' | 'failure' | 'pending' | 'unknown';
export interface Integration {
  id: string; workspaceId: string; provider: RepoProvider; owner: string;
  status: 'connected' | 'disconnected' | 'error'; lastSyncedAt: string | null;
  createdAt: string; updatedAt: string;
}
export interface Repository {
  id: string; workspaceId: string; integrationId: string | null; projectId: string | null;
  provider: RepoProvider; externalId: string; owner: string; name: string; fullName: string;
  description: string; language: string | null; stars: number; forks: number; openIssues: number;
  url: string; defaultBranch: string; isPrivate: boolean; ciStatus: CiStatus;
  lastSyncedAt: string | null; createdAt: string; updatedAt: string;
}
export interface RepoBranch { id: string; workspaceId: string; repositoryId: string; name: string; sha: string; protected: boolean }
export interface RepoCommit {
  id: string; workspaceId: string; repositoryId: string; sha: string; message: string;
  authorName: string; authorLogin: string | null; url: string; committedAt: string | null;
  /** Tasks linked via a DP-<task-id-prefix> reference in the commit message. */
  taskIds: string[];
}
export interface RepoPullRequest {
  id: string; workspaceId: string; repositoryId: string; number: number; title: string;
  state: 'open' | 'merged' | 'closed' | 'draft'; authorLogin: string | null;
  sourceBranch: string | null; targetBranch: string | null; url: string | null;
  headSha: string | null; mergedAt: string | null; createdAt: string; updatedAt: string;
}
export interface RepoIssue {
  id: string; workspaceId: string; repositoryId: string; number: number; title: string;
  state: 'open' | 'closed'; authorLogin: string | null; url: string | null; labels: string[];
  createdAt: string; updatedAt: string;
}
export interface RepoRelease {
  id: string; workspaceId: string; repositoryId: string; externalId: string; tagName: string;
  name: string; url: string | null; publishedAt: string | null;
}
export interface RepoCheckRun {
  id: string; workspaceId: string; repositoryId: string; externalId: string; name: string;
  status: string; conclusion: string | null; headSha: string | null; url: string | null;
  createdAt: string; updatedAt: string;
}

// Phase 4: AI layer. API keys are never part of any shared/public shape:
// only hasKey + keyLast4 cross the wire.
export type AiProviderKind = 'openai' | 'anthropic' | 'gemini' | 'ollama' | 'openai-compatible';
export type AiFeature = 'chat' | 'code_review' | 'project_manager' | 'embeddings';
export interface AiFeatureModels { chat?: string; code_review?: string; project_manager?: string; embeddings?: string }
export interface AiProvider {
  id: string; workspaceId: string; name: string; kind: AiProviderKind;
  baseUrl: string | null; models: AiFeatureModels;
  temperature: number; maxTokens: number;
  monthlyTokenLimit: number | null; monthlyCostLimitUsd: number | null;
  inputCostPer1k: number; outputCostPer1k: number;
  isActive: boolean; hasKey: boolean; keyLast4: string | null;
  createdAt: string; updatedAt: string;
}
export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export interface CodeReviewFinding {
  id: string; source: 'static' | 'ai'; severity: FindingSeverity; category: string;
  filePath: string | null; line: number | null; evidence: string;
  explanation: string; suggestion: string; confidence: number;
}
export interface AiCodeReview {
  id: string; workspaceId: string; title: string; status: string; summary: string;
  aiUsed: boolean; aiError: string | null; findings: CodeReviewFinding[];
  createdAt: string; updatedAt: string;
}
export interface ProjectPlanTask { title: string; description: string; priority: TaskPriority; estimateDaysMin: number; estimateDaysMax: number }
export interface ProjectPlan {
  title: string; summary: string;
  functionalRequirements: string[]; nonFunctionalRequirements: string[];
  phases: Array<{ name: string; description: string; tasks: ProjectPlanTask[] }>;
  risks: Array<{ title: string; mitigation: string }>;
  assumptions: string[];
  estimate: { daysMin: number; daysMax: number; currencyNote: string };
}
export interface AiProjectDraft {
  id: string; workspaceId: string; description: string;
  status: 'draft' | 'approved' | 'discarded'; plan: ProjectPlan;
  projectId: string | null; createdAt: string; updatedAt: string;
}
export interface AiDocument {
  id: string; workspaceId: string; title: string; chunkCount: number;
  embeddingMethod: 'provider' | 'local-hash'; createdAt: string; updatedAt: string;
}
export interface KnowledgeCitation {
  documentId: string; documentTitle: string; chunkId: string; chunkIndex: number;
  content: string; score: number;
}
export interface AiConversation { id: string; workspaceId: string; userId: string; title: string; createdAt: string; updatedAt: string }
export interface AiMessage { id: string; workspaceId: string; conversationId: string; role: 'user' | 'assistant' | 'system'; content: string; createdAt: string }
export interface AiUsageSummary {
  monthTokens: number; monthCostUsd: number;
  byFeature: Record<string, { tokens: number; costUsd: number; calls: number }>;
}

// Phase 5: security center + API monitoring
export type SecurityFindingStatus = 'open' | 'acknowledged' | 'resolved' | 'false_positive';
export interface SecurityScan {
  id: string; workspaceId: string; repositoryId: string | null;
  scanType: 'dependencies' | 'code' | 'import'; source: string;
  status: 'completed' | 'failed';
  summary: Record<string, unknown>;
  createdAt: string; completedAt: string | null;
}
export interface SecurityFinding {
  id: string; workspaceId: string; scanId: string | null;
  source: string; category: string; title: string; description: string;
  severity: FindingSeverity; status: SecurityFindingStatus;
  cveId: string | null; packageName: string | null; packageVersion: string | null;
  fixedVersion: string | null; filePath: string | null; line: number | null;
  evidence: string; taskId: string | null;
  createdAt: string; updatedAt: string;
}
export type MonitorStatusValue = 'up' | 'down' | 'degraded' | 'paused' | 'unknown';
export interface ApiMonitor {
  id: string; workspaceId: string; name: string; url: string; method: string;
  intervalSeconds: number; expectedStatus: number; timeoutMs: number;
  keyword: string | null; isPublic: boolean; enabled: boolean;
  status: MonitorStatusValue; consecutiveFailures: number;
  lastCheckedAt: string | null; sslExpiresAt: string | null;
  createdAt: string; updatedAt: string;
}
export interface MonitorCheck {
  id: string; workspaceId: string; monitorId: string;
  statusCode: number | null; responseMs: number | null; isUp: boolean;
  error: string | null; checkedAt: string;
}
export interface Incident {
  id: string; workspaceId: string; monitorId: string | null;
  title: string; description: string; severity: FindingSeverity;
  status: 'open' | 'resolved'; startedAt: string; resolvedAt: string | null;
  createdAt: string; updatedAt: string;
}

// Phase 6: CRM, client portal, billing, collaboration, automation, reports.
// Money is stored as plain numbers in the API shape (2dp rounded at the
// boundary); Prisma persists Decimal. No card data ever crosses the wire.
export interface LineItem { description: string; quantity: number; unitPrice: number }
export interface CrmClient {
  id: string; workspaceId: string; name: string; company: string | null;
  email: string | null; phone: string | null; notes: string | null;
  /** Portal login user linked to this client, if any. */
  userId: string | null; status: 'active' | 'archived';
  createdAt: string; updatedAt: string;
}
export interface CrmContact {
  id: string; workspaceId: string; clientId: string; name: string;
  email: string | null; phone: string | null; role: string | null;
  createdAt: string; updatedAt: string;
}
export type LeadStatus = 'new' | 'contacted' | 'qualified' | 'converted' | 'lost';
export interface Lead {
  id: string; workspaceId: string; clientId: string | null; ownerId: string | null;
  name: string; email: string | null; source: string | null; status: LeadStatus;
  score: number | null; notes: string | null; nextFollowUpAt: string | null;
  createdAt: string; updatedAt: string;
}
export type OpportunityStage = 'discovery' | 'qualification' | 'proposal' | 'negotiation' | 'won' | 'lost';
export interface Opportunity {
  id: string; workspaceId: string; clientId: string | null; leadId: string | null;
  ownerId: string | null; name: string; stage: OpportunityStage;
  amount: number | null; currency: string; probability: number | null;
  closeDate: string | null; createdAt: string; updatedAt: string;
}
export type ProposalStatus = 'draft' | 'sent' | 'accepted' | 'rejected' | 'expired';
export interface Proposal {
  id: string; workspaceId: string; clientId: string | null; opportunityId: string | null;
  title: string; body: string | null; status: ProposalStatus; items: LineItem[];
  currency: string; taxRate: number; subtotal: number; taxTotal: number; total: number;
  validUntil: string | null; sentAt: string | null; acceptedAt: string | null;
  projectId: string | null; createdAt: string; updatedAt: string;
}
export interface FollowUp {
  id: string; workspaceId: string; entityType: string; entityId: string;
  title: string; dueAt: string; doneAt: string | null; assigneeId: string | null;
  createdAt: string; updatedAt: string;
}
export interface PlanLimits { members: number; projects: number; repositories: number; aiTokensPerMonth: number; monitors: number }
export interface SubscriptionPlan {
  id: string; workspaceId: string; slug: string; name: string;
  tier: 'free' | 'pro' | 'business' | 'enterprise';
  interval: 'monthly' | 'yearly'; price: number; currency: string;
  limits: PlanLimits; features: string[]; isActive: boolean;
  createdAt: string; updatedAt: string;
}
export type SubscriptionStatus = 'trialing' | 'active' | 'past_due' | 'cancelled' | 'expired';
export interface Subscription {
  id: string; workspaceId: string; planId: string; status: SubscriptionStatus;
  provider: string | null; providerCustomerId: string | null; providerSubscriptionId: string | null;
  currentPeriodStart: string | null; currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean; trialEndsAt: string | null; couponCode: string | null;
  createdAt: string; updatedAt: string;
}
export interface Coupon {
  id: string; workspaceId: string; code: string; percentOff: number | null;
  amountOff: number | null; currency: string; maxRedemptions: number | null;
  redeemedCount: number; expiresAt: string | null; isActive: boolean;
  createdAt: string; updatedAt: string;
}
export type InvoiceStatus = 'draft' | 'sent' | 'paid' | 'overdue' | 'void' | 'partially_paid';
export interface Invoice {
  id: string; workspaceId: string; clientId: string | null; subscriptionId: string | null;
  number: string; status: InvoiceStatus; currency: string; items: LineItem[];
  subtotal: number; discount: number; taxRate: number; taxTotal: number; total: number;
  amountPaid: number; issuedAt: string | null; dueDate: string | null; paidAt: string | null;
  notes: string | null; createdAt: string; updatedAt: string;
}
export interface Payment {
  id: string; workspaceId: string; invoiceId: string | null; subscriptionId: string | null;
  amount: number; currency: string; method: string; status: 'recorded' | 'succeeded' | 'failed' | 'refunded';
  reference: string | null; note: string | null; paidAt: string; createdAt: string;
}
export interface Channel {
  id: string; workspaceId: string; projectId: string | null; name: string;
  type: 'public' | 'private' | 'direct'; topic: string | null; memberIds: string[];
  createdAt: string; updatedAt: string;
}
export interface ChatMessage {
  id: string; workspaceId: string; channelId: string; authorId: string; authorName: string;
  parentId: string | null; body: string; mentions: string[]; pinnedAt: string | null;
  editedAt: string | null; createdAt: string; updatedAt: string;
  reactions?: Array<{ emoji: string; userIds: string[] }>;
}
export interface MessageReaction {
  id: string; workspaceId: string; messageId: string; userId: string; emoji: string; createdAt: string;
}
export type AutomationTriggerType = 'task.created' | 'task.status_changed' | 'task.overdue' | 'security.critical_finding' | 'monitor.incident' | 'repo.pr_merged' | 'crm.proposal_accepted';
export interface AutomationCondition { field: string; op: 'eq' | 'neq' | 'contains' | 'gte' | 'lte'; value: unknown }
export interface AutomationAction { type: 'create_task' | 'notify' | 'set_task_priority'; title?: string; message?: string; priority?: TaskPriority; projectId?: string; userId?: string }
export interface AutomationRule {
  id: string; workspaceId: string; name: string; description: string | null;
  status: 'active' | 'paused' | 'draft';
  trigger: { type: AutomationTriggerType };
  conditions: AutomationCondition[]; actions: AutomationAction[];
  createdAt: string; updatedAt: string;
}
export interface AutomationExecution {
  id: string; workspaceId: string; workflowId: string;
  status: 'succeeded' | 'failed' | 'skipped';
  trigger: Record<string, unknown>; output: Record<string, unknown> | null;
  error: string | null; createdAt: string; completedAt: string | null;
}
