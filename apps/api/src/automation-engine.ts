/**
 * Phase 6 automation event bus: a tiny in-process bridge between domain
 * services (tasks, security findings, monitors, repos, CRM) and the
 * collaboration/automation service that owns rule evaluation.
 *
 * Why a module-level bus instead of direct calls: the emitters live in
 * services that must not depend on CollabService (and vice versa), so the
 * coordinator wires emitAutomationEvent(...) calls into those services and
 * CollabService registers itself as the single handler on construction.
 *
 * Loop prevention is two-layered:
 *  1. Depth cap here: events emitted at depth > MAX_DEPTH are dropped.
 *     Handlers that cause new domain events (e.g. a create_task action)
 *     re-emit with depth + 1, so a rule that creates a task on
 *     task.created terminates after a bounded chain instead of recursing
 *     forever.
 *  2. Handler-side dedupe (in CollabService.runAutomations): the same rule
 *     firing for the same entity within a short window is recorded as a
 *     skipped execution rather than executed again.
 *
 * emitAutomationEvent never throws: automation is a side effect and must
 * never break the caller path that produced the event (task creation,
 * finding scans, ...). Handler failures are swallowed here; the handler
 * itself records failed executions for observability.
 */

export type AutomationHandler = (
  workspaceId: string,
  triggerType: string,
  payload: Record<string, unknown>,
  depth: number,
) => Promise<void>;

/** Events deeper than this are dropped (see loop-prevention note above). */
export const MAX_AUTOMATION_DEPTH = 3;

let handler: AutomationHandler | null = null;

/**
 * Register the single automation handler, replacing any previous one.
 * Replacement (not a list) keeps exactly one rule evaluator per process;
 * constructing a second CollabService (e.g. in tests) simply rebinds it.
 */
export function registerAutomationHandler(next: AutomationHandler): void {
  handler = next;
}

/**
 * Emit a domain event to the registered handler. No-op when no handler is
 * registered or the depth cap is exceeded; handler errors are caught so
 * callers can safely `await` this inline.
 */
export async function emitAutomationEvent(
  workspaceId: string,
  triggerType: string,
  payload: Record<string, unknown>,
  depth = 0,
): Promise<void> {
  if (!handler || depth > MAX_AUTOMATION_DEPTH) return;
  try {
    await handler(workspaceId, triggerType, payload, depth);
  } catch {
    // Intentionally swallowed: automation failures are recorded as failed
    // executions by the handler and must never fail the emitting request.
  }
}
