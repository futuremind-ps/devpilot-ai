# ADR-0002: Tenant isolation — workspace scoping, 404 for non-members

- Status: Accepted
- Date: 2027-01-01

## Context

DevPilot AI is multi-tenant: a workspace's projects, tasks, documents, and code-review data must never be visible to another workspace's users. The classic failure is IDOR — fetching an entity by ID without checking tenant membership — compounded by error responses that confirm an entity exists (`403`) and invite enumeration.

## Decision

1. **Workspace is the tenant.** Every tenant-scoped model carries `workspaceId` with an index (see DATABASE_SCHEMA.md); child rows denormalize it so isolation never depends on a join.
2. **Check membership before data.** Tenant endpoints resolve the workspace and the caller's `WorkspaceMember` row first, then run queries filtered by `workspaceId`. Fetch-by-ID endpoints load the entity, then verify membership in its workspace before returning anything.
3. **404, not 403, for non-members.** Unknown workspace, foreign-tenant entity, and nonexistent ID are indistinguishable: all `404`. `403` is used only when the caller *is* a member but their role (`owner/admin/member/viewer`) is insufficient.
4. **RBAC layered on membership.** Viewer is read-only; member management is admin+; `owner` cannot be granted through the member endpoint.
5. **Tests are part of the decision.** Every tenant endpoint ships with cross-tenant tests expecting 404 and role tests expecting 403 (TESTING.md).

## Consequences

- Slightly more query work (membership lookup per request; cache later if profiling demands).
- Clients cannot distinguish "deleted" from "no access" — intentional; UI copy says "not found or no access".
- Future row-level security in Postgres may add defense-in-depth, but application checks remain the primary boundary and are not removed if RLS is added.
- AI retrieval, exports, search, and background jobs must apply the same `workspaceId` scoping; a job payload always carries its workspace context.
