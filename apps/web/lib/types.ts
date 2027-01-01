import type { Project, Task, TaskStatus } from '@devpilot/shared';

export type {
  AppNotification, Label, Milestone, MilestoneStatus, Project, PublicUser,
  Sprint, SprintStatus, Task, TaskComment, TaskDependency, TaskPriority,
  TaskStatus, Workspace, WorkspaceRole,
} from '@devpilot/shared';

/** Normalized workspace member (GET /workspaces/:id returns members). */
export interface Member { id: string; name: string; email?: string; role?: string }

export interface ProjectProgress {
  projectId: string; name: string; status: string;
  totalTasks: number; doneTasks: number; percent: number;
}

export interface ActivityItem {
  id: string; action: string; entityType: string; entityId: string;
  actorId: string; createdAt: string;
}

/** GET /dashboard/summary payload; newer fields are optional (defensive). */
export interface DashboardSummary {
  workspaceId?: string;
  projects: { total: number; active: number; completed: number };
  tasks: {
    total: number; open: number; done: number;
    overdue?: number; byStatus?: Partial<Record<TaskStatus, number>>;
  };
  members: number;
  projectProgress?: ProjectProgress[];
  recentActivity?: ActivityItem[];
}

export interface TaskFilters { q: string; status: string; priority: string; sprintId: string }
export const EMPTY_FILTERS: TaskFilters = { q: '', status: '', priority: '', sprintId: '' };

/* ---- Phase 3: repositories (local types; not in @devpilot/shared yet) ---- */

export type RepositoryProvider = 'github' | 'gitlab';
export type CiStatus = 'success' | 'failure' | 'pending' | 'unknown';

export interface Repository {
  id: string;
  workspaceId: string;
  integrationId: string | null;
  projectId: string | null;
  provider: RepositoryProvider;
  externalId: string;
  owner: string;
  name: string;
  fullName: string;
  description: string | null;
  language: string | null;
  stars: number;
  forks: number;
  openIssues: number;
  url: string;
  defaultBranch: string | null;
  isPrivate: boolean;
  ciStatus: CiStatus;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RepositoryIntegration {
  id: string;
  provider?: RepositoryProvider;
  owner?: string;
}

export interface RepositoryBranch { id: string; name: string; sha: string | null; protected: boolean }

export interface RepositoryCommit {
  id: string; sha: string; message: string;
  authorName: string | null; authorLogin: string | null;
  url: string | null; committedAt: string | null; taskIds: string[];
}

export interface RepositoryPullRequest {
  id: string; number: number; title: string; state: string;
  authorLogin: string | null; sourceBranch: string | null; targetBranch: string | null;
  url: string | null; mergedAt: string | null;
}

export interface RepositoryIssue {
  id: string; number: number; title: string; state: string;
  authorLogin: string | null; url: string | null; labels: string[];
}

export interface RepositoryRelease {
  id: string; tagName: string; name: string | null;
  url: string | null; publishedAt: string | null;
}

export interface RepositoryCheckRun {
  id: string; name: string; status: string; conclusion: string | null;
  headSha: string | null; url: string | null;
}

export interface RepositoryStats {
  branches: number; commits: number; openPullRequests: number;
  openIssues: number; releases: number; ciStatus: CiStatus;
}

/** GET /repositories/:id payload. */
export interface RepositoryDetail {
  repository: Repository;
  branches: RepositoryBranch[];
  commits: RepositoryCommit[];
  pullRequests: RepositoryPullRequest[];
  issues: RepositoryIssue[];
  releases: RepositoryRelease[];
  checkRuns: RepositoryCheckRun[];
  stats: RepositoryStats;
}

/** POST /workspaces/:id/integrations/:provider/import payload. */
export interface RepositoryImportResult {
  integration: RepositoryIntegration;
  repositories: Repository[];
  imported: number;
}

/** POST /repositories/:id/sync payload. */
export interface RepositorySyncResult {
  repository: Repository;
  stats: RepositoryStats;
  synced: {
    branches: number; commits: number; pullRequests: number; issues: number;
    releases: number; checkRuns: number; linkedTasks: number;
  };
}

/* ---- Phase 4: AI providers, code review, project drafts, knowledge, chat ---- */

export type AiProviderKind =
  | 'openai' | 'anthropic' | 'gemini' | 'ollama' | 'openai-compatible';

export interface AiProviderModels {
  chat?: string;
  code_review?: string;
  project_manager?: string;
  embeddings?: string;
}

export interface AiProvider {
  id: string;
  workspaceId: string;
  name: string;
  kind: AiProviderKind;
  baseUrl: string | null;
  models: AiProviderModels;
  temperature: number;
  maxTokens: number;
  monthlyTokenLimit: number | null;
  monthlyCostLimitUsd: number | null;
  inputCostPer1k: number;
  outputCostPer1k: number;
  isActive: boolean;
  /** The API never returns the key itself, only whether one is stored. */
  hasKey: boolean;
  keyLast4: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AiUsageByFeature { tokens: number; costUsd: number; calls: number }

export interface AiUsage {
  monthTokens: number;
  monthCostUsd: number;
  byFeature: Record<string, AiUsageByFeature>;
}

/** GET /workspaces/:id/ai/providers payload. */
export interface AiProvidersResponse {
  providers: AiProvider[];
  encryptionConfigured: boolean;
  usage: AiUsage;
}

/** POST/PATCH provider body; omitted/empty apiKey on PATCH keeps the stored key. */
export interface AiProviderInput {
  name: string;
  kind: AiProviderKind;
  baseUrl: string | null;
  apiKey?: string;
  models: AiProviderModels;
  temperature: number;
  maxTokens: number;
  monthlyTokenLimit: number | null;
  monthlyCostLimitUsd: number | null;
  inputCostPer1k: number;
  outputCostPer1k: number;
  isActive: boolean;
}

export type CodeReviewSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type CodeReviewFindingSource = 'static' | 'ai';

export interface CodeReviewFinding {
  id: string;
  source: CodeReviewFindingSource;
  severity: CodeReviewSeverity;
  category: string;
  filePath: string | null;
  line: number | null;
  evidence: string;
  explanation: string;
  suggestion: string;
  confidence: number;
}

export interface CodeReview {
  id: string;
  title: string | null;
  status: string;
  summary: string;
  aiUsed: boolean;
  aiError: string | null;
  /** List responses may omit findings; POST responses include them. */
  findings?: CodeReviewFinding[];
  createdAt: string;
}

export interface ProjectDraftTask {
  title: string;
  description: string;
  priority: string;
  estimateDaysMin: number;
  estimateDaysMax: number;
}

export interface ProjectDraftPhase {
  name: string;
  description: string;
  tasks: ProjectDraftTask[];
}

export interface ProjectDraftPlan {
  title: string;
  summary: string;
  functionalRequirements: string[];
  nonFunctionalRequirements: string[];
  phases: ProjectDraftPhase[];
  risks: { title: string; mitigation: string }[];
  assumptions: string[];
  estimate: { daysMin: number; daysMax: number; currencyNote: string };
}

export type ProjectDraftStatus = 'draft' | 'approved' | 'discarded';

export interface ProjectDraft {
  id: string;
  workspaceId: string;
  description: string;
  status: ProjectDraftStatus;
  plan: ProjectDraftPlan;
  projectId: string | null;
  createdAt: string;
}

/** POST /ai/project-drafts/:id/approve payload. */
export interface ProjectDraftApproveResult {
  draft: ProjectDraft;
  project: Project | null;
  tasks: Task[];
}

export type KnowledgeEmbeddingMethod = 'provider' | 'local-hash';

export interface KnowledgeDocument {
  id: string;
  title: string;
  chunkCount: number;
  embeddingMethod: KnowledgeEmbeddingMethod;
  createdAt: string;
}

export interface KnowledgeChunkResult {
  documentId: string;
  documentTitle: string;
  chunkId: string;
  chunkIndex: number;
  content: string;
  score: number;
}

export interface KnowledgeSearchResult {
  results: KnowledgeChunkResult[];
  method: string;
}

export interface KnowledgeAskResult {
  answer: string;
  mode: 'ai' | 'extractive';
  citations: KnowledgeChunkResult[];
}

export interface AiConversation {
  id: string;
  title: string | null;
  createdAt: string;
}

export interface AiMessage {
  id: string;
  role: string;
  content: string;
  createdAt: string;
}

/* ---- Phase 5: security scanning ---- */

export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type SecurityFindingStatus =
  | 'open' | 'acknowledged' | 'resolved' | 'false_positive';
export type SecurityToolName = 'semgrep' | 'trivy' | 'gitleaks' | 'zap';

export interface SecurityToolAvailability {
  available: boolean;
  importSupported: boolean;
}

/** GET /workspaces/:id/security/summary payload. */
export interface SecuritySummary {
  openBySeverity: Record<SecuritySeverity, number>;
  byStatus: Record<SecurityFindingStatus, number>;
  totalScans: number;
  criticalOpen: number;
  tools: Partial<Record<SecurityToolName, SecurityToolAvailability>>;
}

export interface SecurityScan {
  id: string;
  workspaceId: string;
  /** e.g. 'dependencies' | 'code' | 'import'; kept open for server additions. */
  scanType: string;
  status: string;
  source: string | null;
  /** Server-defined rollup (counts etc.); rendered defensively. */
  summary: unknown;
  createdAt: string;
  completedAt: string | null;
}

export interface SecurityFinding {
  id: string;
  scanId: string;
  title: string;
  description: string | null;
  severity: SecuritySeverity;
  status: SecurityFindingStatus;
  cveId: string | null;
  packageName: string | null;
  packageVersion: string | null;
  fixedVersion: string | null;
  filePath: string | null;
  line: number | null;
  evidence: string | null;
  taskId: string | null;
  createdAt: string;
}

/** POST scan endpoints and GET /security/scans/:id payload. */
export interface SecurityScanResult {
  scan: SecurityScan;
  findings: SecurityFinding[];
}

/* ---- Phase 5: uptime monitoring ---- */

export type MonitorStatus = 'up' | 'down' | 'degraded' | 'paused' | 'unknown';
export type IncidentStatus = 'open' | 'resolved';

export interface Monitor {
  id: string;
  workspaceId?: string;
  name: string;
  url: string;
  method: string;
  intervalSeconds: number;
  expectedStatus: number;
  timeoutMs: number;
  keyword: string | null;
  isPublic: boolean;
  enabled: boolean;
  status: MonitorStatus;
  lastCheckedAt: string | null;
  uptimePercent: number | null;
  avgResponseMs: number | null;
  sslExpiresAt: string | null;
  openIncidentId: string | null;
  consecutiveFailures: number;
}

export interface MonitorInput {
  name: string;
  url: string;
  method: string;
  intervalSeconds: number;
  expectedStatus: number;
  timeoutMs: number;
  keyword?: string;
  isPublic: boolean;
  enabled: boolean;
}

export interface MonitorCheck {
  id: string;
  monitorId?: string;
  statusCode: number | null;
  responseMs: number | null;
  isUp: boolean;
  error: string | null;
  checkedAt: string;
}

export interface Incident {
  id: string;
  monitorId: string;
  title: string;
  severity: string;
  status: IncidentStatus;
  startedAt: string;
  resolvedAt: string | null;
}
