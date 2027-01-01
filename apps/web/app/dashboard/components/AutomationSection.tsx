'use client';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { api } from '../../../lib/api';
import type { Project } from '../../../lib/types';
import { useFormatDate } from './shared';

const enc = encodeURIComponent;

/* Local mirrors of the Phase 6 automation shapes in packages/shared. */
type TriggerType = 'task.created' | 'task.status_changed' | 'task.overdue'
  | 'security.critical_finding' | 'monitor.incident' | 'repo.pr_merged' | 'crm.proposal_accepted';
interface Condition { field: string; op: 'eq' | 'neq' | 'contains' | 'gte' | 'lte'; value: unknown }
interface RuleAction {
  type: 'create_task' | 'notify' | 'set_task_priority';
  title?: string; message?: string; priority?: string; projectId?: string; userId?: string;
}
interface Rule {
  id: string; name: string; description: string | null;
  status: 'active' | 'paused' | 'draft';
  trigger: { type: TriggerType }; conditions: Condition[]; actions: RuleAction[];
}
interface Template {
  id?: string; key?: string; name: string; description?: string | null;
  trigger: { type: TriggerType }; conditions?: Condition[]; actions?: RuleAction[];
  rule?: { name?: string; trigger: { type: TriggerType }; conditions?: Condition[]; actions?: RuleAction[] };
}
interface Execution {
  id: string; status: 'succeeded' | 'failed' | 'skipped';
  error: string | null; createdAt: string;
}

const TRIGGERS: TriggerType[] = [
  'task.created', 'task.status_changed', 'task.overdue', 'security.critical_finding',
  'monitor.incident', 'repo.pr_merged', 'crm.proposal_accepted',
];
const OPS: Condition['op'][] = ['eq', 'neq', 'contains', 'gte', 'lte'];
const ACTION_TYPES: RuleAction['type'][] = ['create_task', 'notify', 'set_task_priority'];
const PRIORITIES = ['low', 'medium', 'high', 'critical'];

function pick<T>(payload: unknown, keys: string[]): T[] {
  const root = (payload ?? {}) as Record<string, unknown>;
  for (const k of keys) if (Array.isArray(root[k])) return root[k] as T[];
  return Array.isArray(payload) ? (payload as T[]) : [];
}

interface Props { workspaceId: string; canManage: boolean; projects: Project[] }

/**
 * Phase 6 automation: rule builder (trigger + condition rows + action rows),
 * one-click templates, enable/pause, executions, and a run-overdue trigger.
 * Only owner/admin manage (canManage). Mount with key={workspaceId}.
 */
export default function AutomationSection({ workspaceId, canManage, projects }: Props) {
  const t = useTranslations();
  const fmtDate = useFormatDate();
  const [rules, setRules] = useState<Rule[]>([]);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [executions, setExecutions] = useState<Execution[]>([]);
  const [execRuleId, setExecRuleId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [name, setName] = useState('');
  const [trigger, setTrigger] = useState<TriggerType>('task.overdue');
  const [conditions, setConditions] = useState<Array<{ field: string; op: Condition['op']; value: string }>>([]);
  const [actions, setActions] = useState<Array<{
    type: RuleAction['type']; title: string; message: string; priority: string; projectId: string;
  }>>([{ type: 'notify', title: '', message: '', priority: 'high', projectId: '' }]);

  const fail = useCallback((e: unknown) => {
    setError(e instanceof Error ? e.message : t('common.requestFailed'));
  }, [t]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    const base = `/workspaces/${enc(workspaceId)}/automations`;
    const [r, tpl] = await Promise.allSettled([
      api<unknown>(base), api<unknown>(`${base}/templates`),
    ]);
    if (r.status === 'fulfilled') setRules(pick<Rule>(r.value, ['automations', 'rules', 'workflows']));
    if (tpl.status === 'fulfilled') setTemplates(pick<Template>(tpl.value, ['templates']));
    const rejected = [r, tpl].find((x) => x.status === 'rejected');
    if (rejected?.status === 'rejected') fail(rejected.reason);
    setLoading(false);
  }, [workspaceId, fail]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  async function act(fn: () => Promise<void>, ok?: string) {
    setError(''); setNotice(''); setBusy(true);
    try { await fn(); if (ok) setNotice(ok); } catch (e) { fail(e); } finally { setBusy(false); }
  }

  async function showExecutions(ruleId: string) {
    if (execRuleId === ruleId) { setExecRuleId(''); setExecutions([]); return; }
    await act(async () => {
      const r = await api<unknown>(`/automations/${enc(ruleId)}/executions`);
      setExecutions(pick<Execution>(r, ['executions']));
      setExecRuleId(ruleId);
    });
  }

  function templateBody(tpl: Template): Record<string, unknown> {
    const src = tpl.rule ?? tpl;
    return {
      name: src.name ?? tpl.name,
      trigger: src.trigger,
      conditions: src.conditions ?? [],
      actions: src.actions ?? [],
    };
  }

  return (
    <section className="panel">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>{t('automation.title')}</h2>
        <span className="row">
          {canManage && (
            <button className="btn secondary small" disabled={busy} onClick={() => act(async () => {
              const r = await api<Record<string, unknown>>(
                `/workspaces/${enc(workspaceId)}/automations/run-overdue`, { method: 'POST', body: {} });
              const detail = Object.entries(r ?? {})
                .filter(([, v]) => typeof v === 'number' || typeof v === 'string')
                .map(([k, v]) => `${k}: ${v}`).join(' · ');
              setNotice(t('automation.runOverdueDone', { detail }));
              await loadAll();
            })}>{t('automation.runOverdue')}</button>
          )}
          <button className="btn secondary small" onClick={() => { setError(''); void loadAll(); }}>
            {t('common.refresh')}
          </button>
        </span>
      </div>
      <p className="muted">{t('automation.subtitle')}</p>
      {!canManage && <p className="muted">{t('automation.readOnly')}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {loading && <p className="muted">{t('common.loading')}</p>}

      <h3>{t('automation.rules')}</h3>
      <ul className="clean">
        {rules.map((rule) => (
          <li key={rule.id}>
            <span>
              <strong>{rule.name}</strong>
              <span className="muted"> · {t(`automation.triggerType.${rule.trigger?.type}`)}
                {' · '}{(rule.conditions ?? []).length} {t('automation.conditions').toLowerCase()}
                {' · '}{(rule.actions ?? []).map((a) => t(`automation.actionType.${a.type}`)).join(', ')}</span>
              {rule.description && <div className="muted">{rule.description}</div>}
            </span>
            <span className="row">
              <span className="badge">{t(`automation.status.${rule.status}`)}</span>
              <button className="btn secondary small" disabled={busy} aria-pressed={execRuleId === rule.id}
                onClick={() => void showExecutions(rule.id)}>{t('automation.viewExecutions')}</button>
              {canManage && (
                <button className="btn secondary small" disabled={busy} onClick={() => act(async () => {
                  await api(`/automations/${enc(rule.id)}`, {
                    method: 'PATCH', body: { status: rule.status === 'active' ? 'paused' : 'active' },
                  });
                  await loadAll();
                })}>{rule.status === 'active' ? t('automation.pause') : t('automation.enable')}</button>
              )}
              {canManage && (
                <button className="btn secondary small" disabled={busy} onClick={() => {
                  if (!window.confirm(t('common.confirmDelete'))) return;
                  void act(async () => {
                    await api(`/automations/${enc(rule.id)}`, { method: 'DELETE' }); await loadAll();
                  });
                }}>{t('common.delete')}</button>
              )}
            </span>
            {execRuleId === rule.id && (
              <div style={{ flexBasis: '100%' }}>
                <h4>{t('automation.executions')}</h4>
                <ul className="clean">
                  {executions.map((ex) => (
                    <li key={ex.id}>
                      <span>{fmtDate(ex.createdAt)}
                        {ex.error && <span className="muted"> · {ex.error}</span>}</span>
                      <span className="badge">{t(`automation.execStatus.${ex.status}`)}</span>
                    </li>
                  ))}
                  {executions.length === 0 && <li className="muted">{t('automation.noExecutions')}</li>}
                </ul>
              </div>
            )}
          </li>
        ))}
        {rules.length === 0 && !loading && <li className="muted">{t('automation.noRules')}</li>}
      </ul>

      <h3>{t('automation.templates')}</h3>
      <div className="grid" style={{ marginTop: 0 }}>
        {templates.map((tpl, i) => (
          <div className="card" key={tpl.id ?? tpl.key ?? `${tpl.name}-${i}`}>
            <h3>{tpl.name}</h3>
            {tpl.description && <p>{tpl.description}</p>}
            <p className="muted">{t(`automation.triggerType.${(tpl.rule ?? tpl).trigger?.type}`)}</p>
            {canManage && (
              <button className="btn small" style={{ marginTop: 10 }} disabled={busy} onClick={() => act(async () => {
                await api(`/workspaces/${enc(workspaceId)}/automations`,
                  { method: 'POST', body: templateBody(tpl) });
                await loadAll();
              }, t('automation.templateCreated'))}>{t('automation.useTemplate')}</button>
            )}
          </div>
        ))}
      </div>
      {templates.length === 0 && !loading && <p className="muted">{t('automation.noTemplates')}</p>}

      {canManage && (
        <>
          <h3>{t('automation.builder')}</h3>
          <div className="row">
            <input aria-label={t('automation.name')} placeholder={t('automation.name')} value={name}
              onChange={(e) => setName(e.target.value)} />
            <select aria-label={t('automation.trigger')} style={{ width: 'auto' }} value={trigger}
              onChange={(e) => setTrigger(e.target.value as TriggerType)}>
              {TRIGGERS.map((x) => <option key={x} value={x}>{t(`automation.triggerType.${x}`)}</option>)}
            </select>
          </div>

          <h4>{t('automation.conditions')}</h4>
          {conditions.map((c, i) => (
            <div className="row" key={i} style={{ marginBottom: 8 }}>
              <input aria-label={t('automation.field')} placeholder={t('automation.field')} value={c.field}
                onChange={(e) => setConditions(conditions.map((x, j) => (j === i ? { ...x, field: e.target.value } : x)))} />
              <select aria-label={t('automation.op')} style={{ width: 'auto' }} value={c.op}
                onChange={(e) => setConditions(conditions.map((x, j) => (j === i ? { ...x, op: e.target.value as Condition['op'] } : x)))}>
                {OPS.map((op) => <option key={op} value={op}>{t(`automation.opLabel.${op}`)}</option>)}
              </select>
              <input aria-label={t('automation.value')} placeholder={t('automation.value')} value={c.value}
                onChange={(e) => setConditions(conditions.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
              <button className="btn secondary small"
                onClick={() => setConditions(conditions.filter((_, j) => j !== i))}>{t('common.delete')}</button>
            </div>
          ))}
          <button className="btn secondary small"
            onClick={() => setConditions([...conditions, { field: '', op: 'eq', value: '' }])}>
            {t('automation.addCondition')}
          </button>

          <h4>{t('automation.actions')}</h4>
          {actions.map((a, i) => (
            <div className="row" key={i} style={{ marginBottom: 8 }}>
              <select aria-label={t('automation.actionTypeLabel')} style={{ width: 'auto' }} value={a.type}
                onChange={(e) => setActions(actions.map((x, j) => (j === i ? { ...x, type: e.target.value as RuleAction['type'] } : x)))}>
                {ACTION_TYPES.map((x) => <option key={x} value={x}>{t(`automation.actionType.${x}`)}</option>)}
              </select>
              {a.type === 'create_task' && (
                <>
                  <input aria-label={t('automation.actionTitle')} placeholder={t('automation.actionTitle')} value={a.title}
                    onChange={(e) => setActions(actions.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))} />
                  <select aria-label={t('automation.project')} style={{ width: 'auto' }} value={a.projectId}
                    onChange={(e) => setActions(actions.map((x, j) => (j === i ? { ...x, projectId: e.target.value } : x)))}>
                    <option value="">{t('automation.project')}</option>
                    {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </>
              )}
              {a.type === 'notify' && (
                <input aria-label={t('automation.message')} placeholder={t('automation.message')} value={a.message}
                  onChange={(e) => setActions(actions.map((x, j) => (j === i ? { ...x, message: e.target.value } : x)))} />
              )}
              {a.type !== 'notify' && (
                <select aria-label={t('automation.priority')} style={{ width: 'auto' }} value={a.priority}
                  onChange={(e) => setActions(actions.map((x, j) => (j === i ? { ...x, priority: e.target.value } : x)))}>
                  {PRIORITIES.map((p) => <option key={p} value={p}>{t(`priority.${p}`)}</option>)}
                </select>
              )}
              <button className="btn secondary small" disabled={actions.length === 1}
                onClick={() => setActions(actions.filter((_, j) => j !== i))}>{t('common.delete')}</button>
            </div>
          ))}
          <div className="row">
            <button className="btn secondary small"
              onClick={() => setActions([...actions, { type: 'notify', title: '', message: '', priority: 'high', projectId: '' }])}>
              {t('automation.addAction')}
            </button>
            <button className="btn small" disabled={busy || !name.trim()} onClick={() => act(async () => {
              await api(`/workspaces/${enc(workspaceId)}/automations`, {
                method: 'POST',
                body: {
                  name: name.trim(),
                  trigger: { type: trigger },
                  conditions: conditions.filter((c) => c.field.trim()).map((c) => ({
                    field: c.field.trim(), op: c.op,
                    value: c.value !== '' && !Number.isNaN(Number(c.value)) ? Number(c.value) : c.value,
                  })),
                  actions: actions.map((a) => {
                    const out: RuleAction = { type: a.type };
                    if (a.type === 'create_task') {
                      if (a.title.trim()) out.title = a.title.trim();
                      if (a.projectId) out.projectId = a.projectId;
                      out.priority = a.priority;
                    } else if (a.type === 'notify') {
                      if (a.message.trim()) out.message = a.message.trim();
                    } else {
                      out.priority = a.priority;
                    }
                    return out;
                  }),
                },
              });
              setName(''); setConditions([]);
              setActions([{ type: 'notify', title: '', message: '', priority: 'high', projectId: '' }]);
              await loadAll();
            }, t('automation.created'))}>{t('automation.createRule')}</button>
          </div>
        </>
      )}
    </section>
  );
}
