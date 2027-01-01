'use client';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { api } from '../../../lib/api';
import { useLocale } from '../../../lib/i18n';
import type { Member } from '../../../lib/types';
import { useFormatDate } from './shared';

const enc = encodeURIComponent;

/* Local mirrors of the Phase 6 shapes in packages/shared/src/index.ts. */
interface LineItem { description: string; quantity: number; unitPrice: number }
interface CrmClient {
  id: string; name: string; company: string | null; email: string | null;
  phone: string | null; notes: string | null; userId: string | null;
  status: 'active' | 'archived';
}
interface CrmContact { id: string; clientId: string; name: string; email: string | null; phone: string | null; role: string | null }
type LeadStatus = 'new' | 'contacted' | 'qualified' | 'converted' | 'lost';
interface Lead { id: string; clientId: string | null; name: string; email: string | null; source: string | null; status: LeadStatus }
type OppStage = 'discovery' | 'qualification' | 'proposal' | 'negotiation' | 'won' | 'lost';
interface Opportunity {
  id: string; clientId: string | null; name: string; stage: OppStage;
  amount: number | null; currency: string; probability: number | null;
}
type ProposalStatus = 'draft' | 'sent' | 'accepted' | 'rejected' | 'expired';
interface Proposal {
  id: string; clientId: string | null; title: string; status: ProposalStatus;
  items: LineItem[]; currency: string; taxRate: number; subtotal: number;
  taxTotal: number; total: number; projectId: string | null;
}
interface FollowUp {
  id: string; entityType: string; entityId: string; title: string;
  dueAt: string; doneAt: string | null;
}

const LEAD_STATUSES: LeadStatus[] = ['new', 'contacted', 'qualified', 'converted', 'lost'];
const STAGES: OppStage[] = ['discovery', 'qualification', 'proposal', 'negotiation', 'won', 'lost'];
const ENTITY_KINDS = ['client', 'lead', 'opportunity', 'proposal'] as const;
type Tab = 'clients' | 'leads' | 'opportunities' | 'proposals' | 'followUps' | 'report';
const TABS: Tab[] = ['clients', 'leads', 'opportunities', 'proposals', 'followUps', 'report'];

/** Pick the first array found under any of `keys` (defensive across shapes). */
function pick<T>(payload: unknown, keys: string[]): T[] {
  const root = (payload ?? {}) as Record<string, unknown>;
  for (const k of keys) if (Array.isArray(root[k])) return root[k] as T[];
  return Array.isArray(payload) ? (payload as T[]) : [];
}

interface Props { workspaceId: string; canWrite: boolean; members: Member[] }

/**
 * Phase 6 CRM: clients (+contacts), leads, opportunity pipeline by stage,
 * proposal builder with line-item totals + accept-to-project, follow-ups and
 * a report summary. Viewer is read-only. Mount with key={workspaceId}.
 */
export default function CrmSection({ workspaceId, canWrite, members }: Props) {
  const t = useTranslations();
  const { locale } = useLocale();
  const fmtDate = useFormatDate();
  const [tab, setTab] = useState<Tab>('clients');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [clients, setClients] = useState<CrmClient[]>([]);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [opps, setOpps] = useState<Opportunity[]>([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [followUps, setFollowUps] = useState<FollowUp[]>([]);
  const [report, setReport] = useState<Record<string, unknown> | null>(null);

  const [selectedClientId, setSelectedClientId] = useState('');
  const [contacts, setContacts] = useState<CrmContact[]>([]);

  const [clientForm, setClientForm] = useState({ name: '', company: '', email: '', phone: '', notes: '', userId: '' });
  const [contactForm, setContactForm] = useState({ name: '', email: '', phone: '', role: '' });
  const [leadForm, setLeadForm] = useState({ name: '', email: '', source: '', status: 'new' as LeadStatus, clientId: '' });
  const [oppForm, setOppForm] = useState({ name: '', stage: 'discovery' as OppStage, amount: '', currency: 'USD', probability: '', clientId: '' });
  const [proposalForm, setProposalForm] = useState({ title: '', clientId: '', currency: 'USD', taxRate: '0' });
  const [items, setItems] = useState<LineItem[]>([{ description: '', quantity: 1, unitPrice: 0 }]);
  const [followForm, setFollowForm] = useState({ entityType: 'client', entityId: '', title: '', dueAt: '' });

  const money = useCallback((n: number | null | undefined, currency = 'USD') => {
    if (n === null || n === undefined) return '—';
    try {
      return new Intl.NumberFormat(locale === 'ar' ? 'ar' : 'en', { style: 'currency', currency }).format(n);
    } catch { return `${n} ${currency}`; }
  }, [locale]);

  const fail = useCallback((e: unknown) => {
    setError(e instanceof Error ? e.message : t('common.requestFailed'));
  }, [t]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    const base = `/workspaces/${enc(workspaceId)}/crm`;
    const [c, l, o, p, f, r] = await Promise.allSettled([
      api<unknown>(`${base}/clients`), api<unknown>(`${base}/leads`),
      api<unknown>(`${base}/opportunities`), api<unknown>(`${base}/proposals`),
      api<unknown>(`${base}/follow-ups`), api<unknown>(`${base}/report`),
    ]);
    if (c.status === 'fulfilled') setClients(pick<CrmClient>(c.value, ['clients']));
    if (l.status === 'fulfilled') setLeads(pick<Lead>(l.value, ['leads']));
    if (o.status === 'fulfilled') setOpps(pick<Opportunity>(o.value, ['opportunities']));
    if (p.status === 'fulfilled') setProposals(pick<Proposal>(p.value, ['proposals']));
    if (f.status === 'fulfilled') setFollowUps(pick<FollowUp>(f.value, ['followUps', 'follow_ups', 'followups']));
    if (r.status === 'fulfilled') {
      const root = (r.value ?? {}) as Record<string, unknown>;
      setReport((root.report ?? root) as Record<string, unknown>);
    }
    const rejected = [c, l, o, p, f].find((x) => x.status === 'rejected');
    if (rejected?.status === 'rejected') fail(rejected.reason);
    setLoading(false);
  }, [workspaceId, fail]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  const loadContacts = useCallback(async (clientId: string) => {
    if (!clientId) { setContacts([]); return; }
    const r = await api<unknown>(`/crm/clients/${enc(clientId)}/contacts`);
    setContacts(pick<CrmContact>(r, ['contacts']));
  }, []);

  useEffect(() => { loadContacts(selectedClientId).catch(fail); }, [selectedClientId, loadContacts, fail]);

  async function act(fn: () => Promise<void>, ok?: string) {
    setError(''); setNotice(''); setBusy(true);
    try { await fn(); if (ok) setNotice(ok); } catch (e) { fail(e); } finally { setBusy(false); }
  }

  const clientName = (id: string | null) => clients.find((c) => c.id === id)?.name ?? '—';
  const entityOptions: Record<string, Array<{ id: string; label: string }>> = {
    client: clients.map((c) => ({ id: c.id, label: c.name })),
    lead: leads.map((l) => ({ id: l.id, label: l.name })),
    opportunity: opps.map((o) => ({ id: o.id, label: o.name })),
    proposal: proposals.map((p) => ({ id: p.id, label: p.title })),
  };
  const entityLabel = (fu: FollowUp) =>
    entityOptions[fu.entityType]?.find((e) => e.id === fu.entityId)?.label ?? fu.entityId;

  const subtotal = items.reduce((s, i) => s + (Number(i.quantity) || 0) * (Number(i.unitPrice) || 0), 0);
  const tax = subtotal * ((Number(proposalForm.taxRate) || 0) / 100);

  const reportStats: Array<[string, number]> = [];
  if (report) {
    for (const [k, v] of Object.entries(report)) {
      if (typeof v === 'number') reportStats.push([k, v]);
      else if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) {
          if (typeof v2 === 'number') reportStats.push([`${k} · ${k2}`, v2]);
        }
      }
    }
  }

  return (
    <section className="panel">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>{t('crm.title')}</h2>
        <button className="btn secondary small" onClick={() => { setError(''); void loadAll(); }}>
          {t('common.refresh')}
        </button>
      </div>
      <p className="muted">{t('crm.subtitle')}</p>
      {!canWrite && <p className="muted">{t('crm.viewerReadOnly')}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {loading && <p className="muted">{t('common.loading')}</p>}

      <div className="tabs" role="group" aria-label={t('crm.title')}>
        {TABS.map((x) => (
          <button key={x} className="btn secondary small" type="button" aria-pressed={tab === x} onClick={() => setTab(x)}>
            {t(`crm.tabs.${x}`)}
          </button>
        ))}
      </div>

      {tab === 'clients' && (
        <>
          {canWrite && (
            <div className="form-grid">
              <div><label htmlFor="crm-client-name">{t('crm.name')}</label>
                <input id="crm-client-name" value={clientForm.name} onChange={(e) => setClientForm({ ...clientForm, name: e.target.value })} /></div>
              <div><label htmlFor="crm-client-company">{t('crm.company')}</label>
                <input id="crm-client-company" value={clientForm.company} onChange={(e) => setClientForm({ ...clientForm, company: e.target.value })} /></div>
              <div><label htmlFor="crm-client-email">{t('crm.email')}</label>
                <input id="crm-client-email" type="email" value={clientForm.email} onChange={(e) => setClientForm({ ...clientForm, email: e.target.value })} /></div>
              <div><label htmlFor="crm-client-phone">{t('crm.phone')}</label>
                <input id="crm-client-phone" value={clientForm.phone} onChange={(e) => setClientForm({ ...clientForm, phone: e.target.value })} /></div>
              <div><label htmlFor="crm-client-user">{t('crm.linkedUser')}</label>
                <select id="crm-client-user" value={clientForm.userId} onChange={(e) => setClientForm({ ...clientForm, userId: e.target.value })}>
                  <option value="">{t('common.none')}</option>
                  {members.map((m) => <option key={m.id} value={m.id}>{m.name}{m.role ? ` (${m.role})` : ''}</option>)}
                </select></div>
              <div><label htmlFor="crm-client-notes">{t('crm.notes')}</label>
                <input id="crm-client-notes" value={clientForm.notes} onChange={(e) => setClientForm({ ...clientForm, notes: e.target.value })} /></div>
            </div>
          )}
          {canWrite && (
            <button className="btn small" disabled={busy || !clientForm.name.trim()} onClick={() => act(async () => {
              const body: Record<string, unknown> = { name: clientForm.name.trim() };
              for (const k of ['company', 'email', 'phone', 'notes', 'userId'] as const) {
                if (clientForm[k].trim()) body[k] = clientForm[k].trim();
              }
              await api(`/workspaces/${enc(workspaceId)}/crm/clients`, { method: 'POST', body });
              setClientForm({ name: '', company: '', email: '', phone: '', notes: '', userId: '' });
              await loadAll();
            }, t('crm.saved'))}>{t('crm.addClient')}</button>
          )}
          <ul className="clean">
            {clients.map((c) => (
              <li key={c.id}>
                <span>
                  <button className="btn secondary small" aria-pressed={c.id === selectedClientId}
                    onClick={() => setSelectedClientId(c.id === selectedClientId ? '' : c.id)}>{c.name}</button>{' '}
                  {c.company && <span className="muted">{c.company} · </span>}
                  {c.email && <span className="muted">{c.email} · </span>}
                  {c.phone && <span className="muted">{c.phone}</span>}
                </span>
                <span className="row">
                  <span className="badge">{t(`crm.clientStatus.${c.status}`)}</span>
                  {canWrite && (
                    <button className="btn secondary small" disabled={busy} onClick={() => act(async () => {
                      await api(`/crm/clients/${enc(c.id)}`, {
                        method: 'PATCH', body: { status: c.status === 'active' ? 'archived' : 'active' },
                      });
                      await loadAll();
                    })}>{c.status === 'active' ? t('crm.archive') : t('crm.unarchive')}</button>
                  )}
                  {canWrite && (
                    <button className="btn secondary small" disabled={busy} onClick={() => {
                      if (!window.confirm(t('common.confirmDelete'))) return;
                      void act(async () => {
                        await api(`/crm/clients/${enc(c.id)}`, { method: 'DELETE' });
                        if (selectedClientId === c.id) setSelectedClientId('');
                        await loadAll();
                      });
                    }}>{t('common.delete')}</button>
                  )}
                </span>
              </li>
            ))}
            {clients.length === 0 && !loading && <li className="muted">{t('crm.noClients')}</li>}
          </ul>

          <h3>{t('crm.contacts')}</h3>
          {!selectedClientId && <p className="muted">{t('crm.selectClientHint')}</p>}
          {selectedClientId && (
            <>
              <ul className="clean">
                {contacts.map((ct) => (
                  <li key={ct.id}>
                    <span>{ct.name}{ct.role && <span className="muted"> · {ct.role}</span>}
                      {ct.email && <span className="muted"> · {ct.email}</span>}
                      {ct.phone && <span className="muted"> · {ct.phone}</span>}</span>
                    {canWrite && (
                      <button className="btn secondary small" disabled={busy} onClick={() => act(async () => {
                        await api(`/crm/contacts/${enc(ct.id)}`, { method: 'DELETE' });
                        await loadContacts(selectedClientId);
                      })}>{t('common.delete')}</button>
                    )}
                  </li>
                ))}
                {contacts.length === 0 && <li className="muted">{t('crm.noContacts')}</li>}
              </ul>
              {canWrite && (
                <div className="row" style={{ marginTop: 10 }}>
                  <input aria-label={t('crm.name')} placeholder={t('crm.name')} value={contactForm.name}
                    onChange={(e) => setContactForm({ ...contactForm, name: e.target.value })} />
                  <input aria-label={t('crm.email')} placeholder={t('crm.email')} value={contactForm.email}
                    onChange={(e) => setContactForm({ ...contactForm, email: e.target.value })} />
                  <input aria-label={t('crm.phone')} placeholder={t('crm.phone')} value={contactForm.phone}
                    onChange={(e) => setContactForm({ ...contactForm, phone: e.target.value })} />
                  <input aria-label={t('crm.contactRole')} placeholder={t('crm.contactRole')} value={contactForm.role}
                    onChange={(e) => setContactForm({ ...contactForm, role: e.target.value })} />
                  <button className="btn small" disabled={busy || !contactForm.name.trim()} onClick={() => act(async () => {
                    const body: Record<string, unknown> = { name: contactForm.name.trim() };
                    for (const k of ['email', 'phone', 'role'] as const) {
                      if (contactForm[k].trim()) body[k] = contactForm[k].trim();
                    }
                    await api(`/crm/clients/${enc(selectedClientId)}/contacts`, { method: 'POST', body });
                    setContactForm({ name: '', email: '', phone: '', role: '' });
                    await loadContacts(selectedClientId);
                  })}>{t('crm.addContact')}</button>
                </div>
              )}
            </>
          )}
        </>
      )}

      {tab === 'leads' && (
        <>
          {canWrite && (
            <div className="row">
              <input aria-label={t('crm.name')} placeholder={t('crm.name')} value={leadForm.name}
                onChange={(e) => setLeadForm({ ...leadForm, name: e.target.value })} />
              <input aria-label={t('crm.email')} placeholder={t('crm.email')} value={leadForm.email}
                onChange={(e) => setLeadForm({ ...leadForm, email: e.target.value })} />
              <input aria-label={t('crm.source')} placeholder={t('crm.source')} value={leadForm.source}
                onChange={(e) => setLeadForm({ ...leadForm, source: e.target.value })} />
              <select aria-label={t('crm.status')} style={{ width: 'auto' }} value={leadForm.status}
                onChange={(e) => setLeadForm({ ...leadForm, status: e.target.value as LeadStatus })}>
                {LEAD_STATUSES.map((s) => <option key={s} value={s}>{t(`crm.leadStatus.${s}`)}</option>)}
              </select>
              <select aria-label={t('crm.client')} style={{ width: 'auto' }} value={leadForm.clientId}
                onChange={(e) => setLeadForm({ ...leadForm, clientId: e.target.value })}>
                <option value="">{t('crm.client')}</option>
                {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <button className="btn small" disabled={busy || !leadForm.name.trim()} onClick={() => act(async () => {
                const body: Record<string, unknown> = { name: leadForm.name.trim(), status: leadForm.status };
                if (leadForm.email.trim()) body.email = leadForm.email.trim();
                if (leadForm.source.trim()) body.source = leadForm.source.trim();
                if (leadForm.clientId) body.clientId = leadForm.clientId;
                await api(`/workspaces/${enc(workspaceId)}/crm/leads`, { method: 'POST', body });
                setLeadForm({ name: '', email: '', source: '', status: 'new', clientId: '' });
                await loadAll();
              }, t('crm.saved'))}>{t('crm.addLead')}</button>
            </div>
          )}
          <ul className="clean">
            {leads.map((l) => (
              <li key={l.id}>
                <span>{l.name}{l.email && <span className="muted"> · {l.email}</span>}
                  {l.source && <span className="muted"> · {l.source}</span>}
                  {l.clientId && <span className="muted"> · {clientName(l.clientId)}</span>}</span>
                <span className="row">
                  {canWrite ? (
                    <select aria-label={t('crm.status')} style={{ width: 'auto' }} value={l.status} disabled={busy}
                      onChange={(e) => act(async () => {
                        await api(`/crm/leads/${enc(l.id)}`, { method: 'PATCH', body: { status: e.target.value } });
                        await loadAll();
                      })}>
                      {LEAD_STATUSES.map((s) => <option key={s} value={s}>{t(`crm.leadStatus.${s}`)}</option>)}
                    </select>
                  ) : <span className="badge">{t(`crm.leadStatus.${l.status}`)}</span>}
                  {canWrite && (
                    <button className="btn secondary small" disabled={busy} onClick={() => {
                      if (!window.confirm(t('common.confirmDelete'))) return;
                      void act(async () => { await api(`/crm/leads/${enc(l.id)}`, { method: 'DELETE' }); await loadAll(); });
                    }}>{t('common.delete')}</button>
                  )}
                </span>
              </li>
            ))}
            {leads.length === 0 && !loading && <li className="muted">{t('crm.noLeads')}</li>}
          </ul>
        </>
      )}

      {tab === 'opportunities' && (
        <>
          {canWrite && (
            <div className="row">
              <input aria-label={t('crm.name')} placeholder={t('crm.name')} value={oppForm.name}
                onChange={(e) => setOppForm({ ...oppForm, name: e.target.value })} />
              <select aria-label={t('crm.stage')} style={{ width: 'auto' }} value={oppForm.stage}
                onChange={(e) => setOppForm({ ...oppForm, stage: e.target.value as OppStage })}>
                {STAGES.map((s) => <option key={s} value={s}>{t(`crm.oppStage.${s}`)}</option>)}
              </select>
              <input aria-label={t('crm.amount')} placeholder={t('crm.amount')} type="number" min="0" step="any"
                style={{ width: 120 }} value={oppForm.amount}
                onChange={(e) => setOppForm({ ...oppForm, amount: e.target.value })} />
              <input aria-label={t('crm.currency')} style={{ width: 80 }} value={oppForm.currency}
                onChange={(e) => setOppForm({ ...oppForm, currency: e.target.value })} />
              <input aria-label={t('crm.probability')} placeholder={t('crm.probability')} type="number" min="0" max="100"
                style={{ width: 130 }} value={oppForm.probability}
                onChange={(e) => setOppForm({ ...oppForm, probability: e.target.value })} />
              <select aria-label={t('crm.client')} style={{ width: 'auto' }} value={oppForm.clientId}
                onChange={(e) => setOppForm({ ...oppForm, clientId: e.target.value })}>
                <option value="">{t('crm.client')}</option>
                {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <button className="btn small" disabled={busy || !oppForm.name.trim()} onClick={() => act(async () => {
                const body: Record<string, unknown> = {
                  name: oppForm.name.trim(), stage: oppForm.stage,
                  currency: oppForm.currency.trim() || 'USD',
                };
                if (oppForm.amount) body.amount = Number(oppForm.amount);
                if (oppForm.probability) body.probability = Number(oppForm.probability);
                if (oppForm.clientId) body.clientId = oppForm.clientId;
                await api(`/workspaces/${enc(workspaceId)}/crm/opportunities`, { method: 'POST', body });
                setOppForm({ name: '', stage: 'discovery', amount: '', currency: 'USD', probability: '', clientId: '' });
                await loadAll();
              }, t('crm.saved'))}>{t('crm.addOpportunity')}</button>
            </div>
          )}
          <div className="board" style={{ gridTemplateColumns: 'repeat(6, minmax(200px, 1fr))', marginTop: 14 }}>
            {STAGES.map((stage) => {
              const inStage = opps.filter((o) => o.stage === stage);
              const total = inStage.reduce((s, o) => s + (o.amount ?? 0), 0);
              return (
                <div className="column" key={stage}>
                  <h3>{t(`crm.oppStage.${stage}`)} <span className="badge">{inStage.length}</span></h3>
                  <p className="muted" style={{ margin: '0 4px 10px' }}>{money(total, inStage[0]?.currency ?? 'USD')}</p>
                  {inStage.map((o) => (
                    <div className="task-card" key={o.id} style={{ cursor: 'default' }}>
                      <strong>{o.name}</strong>
                      <div className="muted">
                        {money(o.amount, o.currency)}
                        {o.probability !== null && <> · {o.probability}%</>}
                        {o.clientId && <> · {clientName(o.clientId)}</>}
                      </div>
                      {canWrite && (
                        <div className="row" style={{ marginTop: 8 }}>
                          <select aria-label={t('crm.stage')} style={{ width: 'auto', flex: 1 }} value={o.stage} disabled={busy}
                            onChange={(e) => act(async () => {
                              await api(`/crm/opportunities/${enc(o.id)}`, { method: 'PATCH', body: { stage: e.target.value } });
                              await loadAll();
                            })}>
                            {STAGES.map((s) => <option key={s} value={s}>{t(`crm.oppStage.${s}`)}</option>)}
                          </select>
                          <button className="btn secondary small" disabled={busy} onClick={() => {
                            if (!window.confirm(t('common.confirmDelete'))) return;
                            void act(async () => {
                              await api(`/crm/opportunities/${enc(o.id)}`, { method: 'DELETE' }); await loadAll();
                            });
                          }}>{t('common.delete')}</button>
                        </div>
                      )}
                    </div>
                  ))}
                  {inStage.length === 0 && <p className="muted">{t('crm.noOpportunities')}</p>}
                </div>
              );
            })}
          </div>
        </>
      )}

      {tab === 'proposals' && (
        <>
          {canWrite && (
            <>
              <div className="row">
                <input aria-label={t('crm.proposalTitle')} placeholder={t('crm.proposalTitle')} value={proposalForm.title}
                  onChange={(e) => setProposalForm({ ...proposalForm, title: e.target.value })} />
                <select aria-label={t('crm.client')} style={{ width: 'auto' }} value={proposalForm.clientId}
                  onChange={(e) => setProposalForm({ ...proposalForm, clientId: e.target.value })}>
                  <option value="">{t('crm.client')}</option>
                  {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                <input aria-label={t('crm.currency')} style={{ width: 80 }} value={proposalForm.currency}
                  onChange={(e) => setProposalForm({ ...proposalForm, currency: e.target.value })} />
                <input aria-label={t('crm.taxRate')} placeholder={t('crm.taxRate')} type="number" min="0" step="any"
                  style={{ width: 130 }} value={proposalForm.taxRate}
                  onChange={(e) => setProposalForm({ ...proposalForm, taxRate: e.target.value })} />
              </div>
              <h3>{t('crm.items')}</h3>
              {items.map((item, i) => (
                <div className="row" key={i} style={{ marginBottom: 8 }}>
                  <input aria-label={t('crm.description')} placeholder={t('crm.description')} value={item.description}
                    onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))} />
                  <input aria-label={t('crm.quantity')} type="number" min="0" step="any" style={{ width: 90 }}
                    value={item.quantity}
                    onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, quantity: Number(e.target.value) } : x)))} />
                  <input aria-label={t('crm.unitPrice')} type="number" min="0" step="any" style={{ width: 130 }}
                    value={item.unitPrice}
                    onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, unitPrice: Number(e.target.value) } : x)))} />
                  <span className="muted">{money((Number(item.quantity) || 0) * (Number(item.unitPrice) || 0), proposalForm.currency || 'USD')}</span>
                  <button className="btn secondary small" disabled={items.length === 1}
                    onClick={() => setItems(items.filter((_, j) => j !== i))}>{t('common.delete')}</button>
                </div>
              ))}
              <div className="row">
                <button className="btn secondary small"
                  onClick={() => setItems([...items, { description: '', quantity: 1, unitPrice: 0 }])}>
                  {t('crm.addItem')}
                </button>
                <span className="muted">
                  {t('crm.subtotal')}: {money(subtotal, proposalForm.currency || 'USD')} ·{' '}
                  {t('crm.tax')}: {money(tax, proposalForm.currency || 'USD')} ·{' '}
                  <strong>{t('crm.total')}: {money(subtotal + tax, proposalForm.currency || 'USD')}</strong>
                </span>
                <button className="btn small" disabled={busy || !proposalForm.title.trim()
                  || items.every((i) => !i.description.trim())}
                  onClick={() => act(async () => {
                    const body: Record<string, unknown> = {
                      title: proposalForm.title.trim(),
                      items: items.filter((i) => i.description.trim())
                        .map((i) => ({ description: i.description.trim(), quantity: Number(i.quantity) || 0, unitPrice: Number(i.unitPrice) || 0 })),
                      currency: proposalForm.currency.trim() || 'USD',
                      taxRate: Number(proposalForm.taxRate) || 0,
                    };
                    if (proposalForm.clientId) body.clientId = proposalForm.clientId;
                    await api(`/workspaces/${enc(workspaceId)}/crm/proposals`, { method: 'POST', body });
                    setProposalForm({ title: '', clientId: '', currency: 'USD', taxRate: '0' });
                    setItems([{ description: '', quantity: 1, unitPrice: 0 }]);
                    await loadAll();
                  }, t('crm.saved'))}>{t('crm.createProposal')}</button>
              </div>
            </>
          )}
          <ul className="clean">
            {proposals.map((p) => (
              <li key={p.id}>
                <span>{p.title}
                  {p.clientId && <span className="muted"> · {clientName(p.clientId)}</span>}
                  <span className="muted"> · {t('crm.subtotal')} {money(p.subtotal, p.currency)} · {t('crm.tax')} {money(p.taxTotal, p.currency)} · <strong>{money(p.total, p.currency)}</strong></span>
                </span>
                <span className="row">
                  <span className="badge">{t(`crm.proposalStatus.${p.status}`)}</span>
                  {canWrite && p.status === 'draft' && (
                    <button className="btn secondary small" disabled={busy} onClick={() => act(async () => {
                      await api(`/crm/proposals/${enc(p.id)}`, { method: 'PATCH', body: { status: 'sent' } });
                      await loadAll();
                    })}>{t('crm.send')}</button>
                  )}
                  {canWrite && p.status !== 'accepted' && (
                    <button className="btn small" disabled={busy} onClick={() => act(async () => {
                      const r = await api<{ proposal: Proposal; project?: { name?: string } | null }>(
                        `/crm/proposals/${enc(p.id)}/accept`, { method: 'POST', body: {} });
                      setNotice(t('crm.acceptedProject', { name: r.project?.name ?? p.title }));
                      await loadAll();
                    })}>{t('crm.accept')}</button>
                  )}
                  {canWrite && (
                    <button className="btn secondary small" disabled={busy} onClick={() => {
                      if (!window.confirm(t('common.confirmDelete'))) return;
                      void act(async () => { await api(`/crm/proposals/${enc(p.id)}`, { method: 'DELETE' }); await loadAll(); });
                    }}>{t('common.delete')}</button>
                  )}
                </span>
              </li>
            ))}
            {proposals.length === 0 && !loading && <li className="muted">{t('crm.noProposals')}</li>}
          </ul>
        </>
      )}

      {tab === 'followUps' && (
        <>
          {canWrite && (
            <div className="row">
              <input aria-label={t('crm.followUpTitle')} placeholder={t('crm.followUpTitle')} value={followForm.title}
                onChange={(e) => setFollowForm({ ...followForm, title: e.target.value })} />
              <select aria-label={t('crm.entityType')} style={{ width: 'auto' }} value={followForm.entityType}
                onChange={(e) => setFollowForm({ ...followForm, entityType: e.target.value, entityId: '' })}>
                {ENTITY_KINDS.map((k) => <option key={k} value={k}>{t(`crm.entityKind.${k}`)}</option>)}
              </select>
              <select aria-label={t('crm.entity')} style={{ width: 'auto' }} value={followForm.entityId}
                onChange={(e) => setFollowForm({ ...followForm, entityId: e.target.value })}>
                <option value="">{t('crm.entity')}</option>
                {(entityOptions[followForm.entityType] ?? []).map((e) => (
                  <option key={e.id} value={e.id}>{e.label}</option>
                ))}
              </select>
              <input aria-label={t('crm.dueAt')} type="datetime-local" style={{ width: 'auto' }} value={followForm.dueAt}
                onChange={(e) => setFollowForm({ ...followForm, dueAt: e.target.value })} />
              <button className="btn small" disabled={busy || !followForm.title.trim() || !followForm.entityId || !followForm.dueAt}
                onClick={() => act(async () => {
                  await api(`/workspaces/${enc(workspaceId)}/crm/follow-ups`, {
                    method: 'POST',
                    body: {
                      entityType: followForm.entityType, entityId: followForm.entityId,
                      title: followForm.title.trim(), dueAt: new Date(followForm.dueAt).toISOString(),
                    },
                  });
                  setFollowForm({ entityType: 'client', entityId: '', title: '', dueAt: '' });
                  await loadAll();
                }, t('crm.saved'))}>{t('crm.addFollowUp')}</button>
            </div>
          )}
          <ul className="clean">
            {followUps.map((fu) => (
              <li key={fu.id}>
                <span>
                  {fu.doneAt ? <s>{fu.title}</s> : fu.title}
                  <span className="muted"> · {entityLabel(fu)} · {fmtDate(fu.dueAt)}</span>
                  {fu.doneAt && <span className="badge" style={{ marginInlineStart: 8 }}>{t('crm.done')}</span>}
                </span>
                <span className="row">
                  {canWrite && (
                    <button className="btn secondary small" disabled={busy} onClick={() => act(async () => {
                      await api(`/crm/follow-ups/${enc(fu.id)}`, {
                        method: 'PATCH', body: { doneAt: fu.doneAt ? null : new Date().toISOString() },
                      });
                      await loadAll();
                    })}>{fu.doneAt ? t('crm.markUndone') : t('crm.markDone')}</button>
                  )}
                  {canWrite && (
                    <button className="btn secondary small" disabled={busy} onClick={() => act(async () => {
                      await api(`/crm/follow-ups/${enc(fu.id)}`, { method: 'DELETE' }); await loadAll();
                    })}>{t('common.delete')}</button>
                  )}
                </span>
              </li>
            ))}
            {followUps.length === 0 && !loading && <li className="muted">{t('crm.noFollowUps')}</li>}
          </ul>
        </>
      )}

      {tab === 'report' && (
        reportStats.length > 0 ? (
          <div className="stat-grid">
            {reportStats.map(([label, value]) => (
              <div className="stat-card" key={label}>
                <div className="value">{new Intl.NumberFormat(locale === 'ar' ? 'ar' : 'en').format(value)}</div>
                <div className="label">{label}</div>
              </div>
            ))}
          </div>
        ) : <p className="muted">{t('crm.reportEmpty')}</p>
      )}
    </section>
  );
}
