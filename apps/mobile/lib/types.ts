export interface User { id: string; name: string; email: string }
export interface Workspace { id: string; name: string; slug: string; ownerId: string }
export interface Project { id: string; workspaceId: string; name: string; description: string; status: string; createdAt: string; updatedAt: string }
export interface Task {
  id: string; workspaceId: string; projectId: string; title: string; description: string;
  status: string; priority: string; assigneeId: string | null; dueDate: string | null;
  position: number; version: number; labelIds: string[]; createdAt: string; updatedAt: string;
}
export interface Summary {
  workspaceId: string;
  projects: { total: number; active: number; completed: number };
  tasks: { total: number; open: number; done: number; overdue: number; byStatus: Record<string, number>; byPriority: Record<string, number> };
  members: number;
  projectProgress: Array<{ projectId: string; name: string; status: string; totalTasks: number; doneTasks: number; percent: number }>;
  recentActivity: Array<{ id: string; action: string; entityType: string; createdAt: string }>;
}
export interface AppNotification { id: string; type: string; title: string; body: string; readAt: string | null; createdAt: string }
export interface Repository {
  id: string; provider: string; fullName: string; description: string; language: string | null;
  stars: number; openIssues: number; ciStatus: string; url: string; lastSyncedAt: string | null;
}
export interface Channel { id: string; name: string; kind: string; isPrivate: boolean }
export interface ChatMessage { id: string; channelId: string; authorId: string; authorName?: string; body: string; createdAt: string }
export interface Monitor { id: string; name: string; url: string; status: string; enabled: boolean; uptimePercent?: number; avgResponseMs?: number | null; lastCheckedAt: string | null }
export interface SecuritySummary { openBySeverity?: Record<string, number>; totalScans?: number; [k: string]: unknown }
