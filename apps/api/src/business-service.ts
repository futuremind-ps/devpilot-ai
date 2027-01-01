import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type {
  Coupon, CrmClient, CrmContact, FollowUp, Invoice, Lead, LeadStatus, LineItem,
  NotificationType, Opportunity, OpportunityStage, Payment, PlanLimits, Project,
  Proposal, ProposalStatus, Subscription, SubscriptionPlan, Task, WorkspaceRole,
} from '@devpilot/shared';
import { emitAutomationEvent } from './automation-engine';
import type { BusinessEntityKind, BusinessRecord, Store, UserRecord } from './store';
import { runWithSystemContext } from './prisma-store';

function fail(status: number, code: string, message: string): never {
  throw new HttpException({ error: { code, message } }, status);
}
const now = () => new Date().toISOString();
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
type Gate = (userId: string, workspaceId: string, permission: string) => Promise<WorkspaceRole>;
type Audit = (workspaceId: string | null, actorId: string | null, action: string, entityType: string, entityId: string | null, metadata?: Record<string, unknown>) => Promise<void>;
type Body = Record<string, unknown>;
type Rec<T> = T & BusinessRecord;

// ---------------------------------------------------------- validation
const str = (v: unknown, field: string, max: number): string => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) fail(400, 'validation', `${field} is required (max ${max} chars)`);
  return (v as string).trim();
};
/** Optional nullable string: undefined -> fallback, null/'' -> null. */
const optStr = (v: unknown, field: string, max: number, fallback: string | null = null): string | null => {
  if (v === undefined) return fallback;
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > max) fail(400, 'validation', `${field} must be a string (max ${max} chars)`);
  return (v as string).trim() || null;
};
const optEmail = (v: unknown, fallback: string | null = null): string | null => {
  const email = optStr(v, 'email', 200, fallback);
  if (email !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'validation', 'email must be a valid email address');
  return email;
};
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T, field: string): T => {
  if (v === undefined) return fallback;
  if (typeof v === 'string' && (allowed as readonly string[]).includes(v)) return v as T;
  return fail(400, 'validation', `${field} must be one of: ${allowed.join(', ')}`);
};
const num = (v: unknown, field: string, min: number, max: number, fallback: number): number => {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    fail(400, 'validation', `${field} must be a finite number between ${min} and ${max}`);
  }
  return v as number;
};
const optNum = (v: unknown, field: string, min: number, max: number, fallback: number | null = null): number | null => {
  if (v === undefined) return fallback;
  if (v === null) return null;
  return num(v, field, min, max, fallback ?? min);
};
const optInt = (v: unknown, field: string, min: number, max: number, fallback: number | null = null): number | null => {
  const n = optNum(v, field, min, max, fallback);
  if (n !== null && !Number.isInteger(n)) fail(400, 'validation', `${field} must be an integer`);
  return n;
};
const optDate = (v: unknown, field: string, fallback: string | null = null): string | null => {
  if (v === undefined) return fallback;
  if (v === null || v === '') return null;
  const d = typeof v === 'string' ? new Date(v) : new Date(NaN);
  if (Number.isNaN(d.getTime())) fail(400, 'validation', `${field} must be a valid ISO date`);
  return d.toISOString();
};
const currency = (v: unknown, fallback = 'USD'): string => {
  if (v === undefined) return fallback;
  if (typeof v !== 'string' || !/^[A-Z]{3}$/.test(v.trim().toUpperCase())) {
    fail(400, 'validation', 'currency must be a 3-letter ISO code (e.g. USD)');
  }
  return (v as string).trim().toUpperCase();
};
/** taxRate is a percent (10 = 10%), applied to the discounted subtotal. */
const taxRate = (v: unknown, fallback = 0): number => num(v, 'taxRate', 0, 100, fallback);
const items = (v: unknown, fallback: LineItem[] = []): LineItem[] => {
  if (v === undefined) return fallback;
  if (!Array.isArray(v) || v.length > 100) fail(400, 'validation', 'items must be an array of at most 100 line items');
  return v.map((raw, i) => {
    const item = (raw ?? {}) as Body;
    return {
      description: str(item.description, `items[${i}].description`, 300),
      quantity: num(item.quantity, `items[${i}].quantity`, 0.0001, 1_000_000, 1),
      unitPrice: round2(num(item.unitPrice, `items[${i}].unitPrice`, 0, 1_000_000_000, 0)),
    };
  });
};
/** Server-side money totals, always rounded to 2dp. */
function totals(lineItems: LineItem[], rate: number, discount = 0) {
  const subtotal = round2(lineItems.reduce((sum, i) => sum + i.quantity * i.unitPrice, 0));
  if (discount > subtotal) fail(400, 'validation', 'discount cannot exceed the subtotal');
  const taxTotal = round2(((subtotal - discount) * rate) / 100);
  return { subtotal, discount: round2(discount), taxTotal, total: round2(subtotal - discount + taxTotal) };
}
const addDays = (iso: string, days: number) => new Date(new Date(iso).getTime() + days * 86_400_000).toISOString();
const addMonths = (iso: string, months: number) => {
  const d = new Date(iso);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString();
};
const byCreatedAsc = <T extends { createdAt: string }>(rows: T[]) =>
  rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
const byCreatedDesc = <T extends { createdAt: string }>(rows: T[]) =>
  rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

const DEFAULT_PLANS: Array<Omit<SubscriptionPlan, 'id' | 'workspaceId' | 'createdAt' | 'updatedAt'>> = [
  {
    slug: 'free', name: 'Free', tier: 'free', interval: 'monthly', price: 0, currency: 'USD',
    limits: { members: 5, projects: 10, repositories: 5, aiTokensPerMonth: 100_000, monitors: 3 },
    features: ['5 members', '10 projects', 'Community support'], isActive: true,
  },
  {
    slug: 'pro', name: 'Pro', tier: 'pro', interval: 'monthly', price: 19, currency: 'USD',
    limits: { members: 25, projects: 100, repositories: 50, aiTokensPerMonth: 2_000_000, monitors: 20 },
    features: ['25 members', '100 projects', 'Priority support'], isActive: true,
  },
  {
    slug: 'business', name: 'Business', tier: 'business', interval: 'monthly', price: 49, currency: 'USD',
    limits: { members: 100, projects: 500, repositories: 200, aiTokensPerMonth: 10_000_000, monitors: 100 },
    features: ['100 members', '500 projects', 'CRM + client portal'], isActive: true,
  },
  {
    slug: 'enterprise', name: 'Enterprise', tier: 'enterprise', interval: 'monthly', price: 149, currency: 'USD',
    limits: { members: -1, projects: -1, repositories: -1, aiTokensPerMonth: -1, monitors: -1 },
    features: ['Unlimited members', 'Unlimited projects', 'Dedicated support'], isActive: true,
  },
];
const FREE_LIMITS: PlanLimits = { ...DEFAULT_PLANS[0].limits };

/**
 * Phase 6: CRM, client portal, billing and reports. Tenant isolation and
 * RBAC go through the shared gate (non-member 404, lacking permission 403).
 * Money totals are computed server-side; no card data is ever accepted —
 * Stripe Checkout is hosted by Stripe and webhooks are signature-verified.
 * Env (STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET / STRIPE_API_BASE_URL) is
 * read at call time so operators/tests can configure it without a restart.
 */
export class BusinessService {
  constructor(
    private readonly store: Store,
    private readonly gate: Gate,
    private readonly audit: Audit,
  ) {}

  // ---------------------------------------------------------- internals
  private async list<T>(kind: BusinessEntityKind, workspaceId: string): Promise<T[]> {
    return this.store.listBusinessEntities<Rec<T>>(kind, workspaceId);
  }
  private async get<T>(kind: BusinessEntityKind, id: string): Promise<T | undefined> {
    return this.store.getBusinessEntity<Rec<T>>(kind, id);
  }
  private async put<T extends { id: string; workspaceId: string }>(kind: BusinessEntityKind, record: T): Promise<void> {
    await this.store.putBusinessEntity(kind, record as unknown as BusinessRecord);
  }
  /** Load an entity and gate on its workspace (cross-tenant id -> 404).
   *  Phase 10 RLS lane: the initial by-id lookup discovers the workspace,
   *  so it runs on the explicit system lane; the gate right after binds
   *  the tenant context (and 404s non-members) before anything is
   *  exposed or mutated. */
  private async owned<T extends { workspaceId: string }>(
    kind: BusinessEntityKind, id: string, user: UserRecord, permission: string, label: string,
  ): Promise<T> {
    const record = await runWithSystemContext(() => this.get<T>(kind, id));
    if (!record) fail(404, 'not_found', `${label} not found`);
    await this.gate(user.id, record!.workspaceId, permission);
    return record!;
  }
  /** Optional reference (clientId/leadId/...) must belong to this workspace.
   *  Called only after the gate (or owned()), so it deliberately stays on
   *  the bound tenant context: under RLS a cross-tenant reference is
   *  invisible and fails validation exactly like a missing one. */
  private async ref(kind: BusinessEntityKind, id: string | null, workspaceId: string, field: string): Promise<string | null> {
    if (!id) return null;
    const record = await this.get<{ workspaceId: string }>(kind, id);
    if (!record || record.workspaceId !== workspaceId) fail(400, 'validation', `${field} must belong to this workspace`);
    return id;
  }
  private async notifyAdmins(
    workspaceId: string, actorId: string | null, type: NotificationType,
    title: string, body: string, entityType: string, entityId: string,
  ) {
    const members = await this.store.listMembers(workspaceId);
    let targets = members.filter((m) => (m.role === 'owner' || m.role === 'admin') && m.userId !== actorId);
    if (!targets.length) targets = members.filter((m) => m.role === 'owner' || m.role === 'admin');
    for (const t of targets) {
      await this.store.createNotification({
        id: randomUUID(), workspaceId, userId: t.userId, type, title, body,
        entityType, entityId, readAt: null, createdAt: now(),
      });
    }
  }

  // ---------------------------------------------------------- CRM: clients
  async createClient(user: UserRecord, workspaceId: string, body: Body) {
    await this.gate(user.id, workspaceId, 'crm:write');
    const ts = now();
    const client: CrmClient = {
      id: randomUUID(), workspaceId,
      name: str(body?.name, 'name', 200),
      company: optStr(body?.company, 'company', 200),
      email: optEmail(body?.email),
      phone: optStr(body?.phone, 'phone', 50),
      notes: optStr(body?.notes, 'notes', 5000),
      userId: optStr(body?.userId, 'userId', 100),
      status: oneOf(body?.status, ['active', 'archived'] as const, 'active', 'status'),
      createdAt: ts, updatedAt: ts,
    };
    await this.put('client', client);
    await this.audit(workspaceId, user.id, 'crm.client_create', 'client', client.id, { name: client.name });
    return { client };
  }
  async listClients(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'crm:read');
    return { clients: byCreatedAsc(await this.list<CrmClient>('client', workspaceId)) };
  }
  async getClient(user: UserRecord, id: string) {
    const client = await this.owned<CrmClient>('client', id, user, 'crm:read', 'client');
    const contacts = (await this.list<CrmContact>('contact', client.workspaceId)).filter((c) => c.clientId === id);
    return { client, contacts: byCreatedAsc(contacts) };
  }
  async updateClient(user: UserRecord, id: string, body: Body) {
    const client = await this.owned<CrmClient>('client', id, user, 'crm:write', 'client');
    const updated: CrmClient = {
      ...client,
      name: body?.name === undefined ? client.name : str(body.name, 'name', 200),
      company: optStr(body?.company, 'company', 200, client.company),
      email: optEmail(body?.email, client.email),
      phone: optStr(body?.phone, 'phone', 50, client.phone),
      notes: optStr(body?.notes, 'notes', 5000, client.notes),
      userId: optStr(body?.userId, 'userId', 100, client.userId),
      status: oneOf(body?.status, ['active', 'archived'] as const, client.status, 'status'),
      updatedAt: now(),
    };
    await this.put('client', updated);
    await this.audit(client.workspaceId, user.id, 'crm.client_update', 'client', id, { name: updated.name });
    return { client: updated };
  }
  async deleteClient(user: UserRecord, id: string) {
    const client = await this.owned<CrmClient>('client', id, user, 'crm:write', 'client');
    // Contacts belong to the client; leads/proposals/invoices/projects keep
    // their history (FK SetNull in Prisma).
    for (const contact of await this.list<CrmContact>('contact', client.workspaceId)) {
      if (contact.clientId === id) await this.store.deleteBusinessEntity('contact', contact.id);
    }
    await this.store.deleteBusinessEntity('client', id);
    await this.audit(client.workspaceId, user.id, 'crm.client_delete', 'client', id, { name: client.name });
    return { deleted: true, id };
  }

  // ---------------------------------------------------------- CRM: contacts
  async createContact(user: UserRecord, clientId: string, body: Body) {
    const client = await this.owned<CrmClient>('client', clientId, user, 'crm:write', 'client');
    const ts = now();
    const contact: CrmContact = {
      id: randomUUID(), workspaceId: client.workspaceId, clientId,
      name: str(body?.name, 'name', 200),
      email: optEmail(body?.email),
      phone: optStr(body?.phone, 'phone', 50),
      role: optStr(body?.role, 'role', 100),
      createdAt: ts, updatedAt: ts,
    };
    await this.put('contact', contact);
    await this.audit(client.workspaceId, user.id, 'crm.contact_create', 'contact', contact.id, { clientId, name: contact.name });
    return { contact };
  }
  async listContacts(user: UserRecord, clientId: string) {
    const client = await this.owned<CrmClient>('client', clientId, user, 'crm:read', 'client');
    const contacts = (await this.list<CrmContact>('contact', client.workspaceId)).filter((c) => c.clientId === clientId);
    return { contacts: byCreatedAsc(contacts) };
  }
  async deleteContact(user: UserRecord, id: string) {
    const contact = await this.owned<CrmContact>('contact', id, user, 'crm:write', 'contact');
    await this.store.deleteBusinessEntity('contact', id);
    await this.audit(contact.workspaceId, user.id, 'crm.contact_delete', 'contact', id, { clientId: contact.clientId });
    return { deleted: true, id };
  }

  // ---------------------------------------------------------- CRM: leads
  async createLead(user: UserRecord, workspaceId: string, body: Body) {
    await this.gate(user.id, workspaceId, 'crm:write');
    const ts = now();
    const lead: Lead = {
      id: randomUUID(), workspaceId,
      clientId: await this.ref('client', optStr(body?.clientId, 'clientId', 100), workspaceId, 'clientId'),
      ownerId: optStr(body?.ownerId, 'ownerId', 100, user.id),
      name: str(body?.name, 'name', 200),
      email: optEmail(body?.email),
      source: optStr(body?.source, 'source', 100),
      status: oneOf<LeadStatus>(body?.status, ['new', 'contacted', 'qualified', 'converted', 'lost'], 'new', 'status'),
      score: optNum(body?.score, 'score', 0, 100),
      notes: optStr(body?.notes, 'notes', 5000),
      nextFollowUpAt: optDate(body?.nextFollowUpAt, 'nextFollowUpAt'),
      createdAt: ts, updatedAt: ts,
    };
    await this.put('lead', lead);
    await this.audit(workspaceId, user.id, 'crm.lead_create', 'lead', lead.id, { name: lead.name, status: lead.status });
    return { lead };
  }
  async listLeads(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'crm:read');
    return { leads: byCreatedAsc(await this.list<Lead>('lead', workspaceId)) };
  }
  async updateLead(user: UserRecord, id: string, body: Body) {
    const lead = await this.owned<Lead>('lead', id, user, 'crm:write', 'lead');
    const updated: Lead = {
      ...lead,
      clientId: body?.clientId === undefined ? lead.clientId
        : await this.ref('client', optStr(body.clientId, 'clientId', 100), lead.workspaceId, 'clientId'),
      ownerId: optStr(body?.ownerId, 'ownerId', 100, lead.ownerId),
      name: body?.name === undefined ? lead.name : str(body.name, 'name', 200),
      email: optEmail(body?.email, lead.email),
      source: optStr(body?.source, 'source', 100, lead.source),
      status: oneOf<LeadStatus>(body?.status, ['new', 'contacted', 'qualified', 'converted', 'lost'], lead.status, 'status'),
      score: optNum(body?.score, 'score', 0, 100, lead.score),
      notes: optStr(body?.notes, 'notes', 5000, lead.notes),
      nextFollowUpAt: optDate(body?.nextFollowUpAt, 'nextFollowUpAt', lead.nextFollowUpAt),
      updatedAt: now(),
    };
    await this.put('lead', updated);
    await this.audit(lead.workspaceId, user.id, 'crm.lead_update', 'lead', id, { status: updated.status });
    return { lead: updated };
  }
  async deleteLead(user: UserRecord, id: string) {
    const lead = await this.owned<Lead>('lead', id, user, 'crm:write', 'lead');
    await this.store.deleteBusinessEntity('lead', id);
    await this.audit(lead.workspaceId, user.id, 'crm.lead_delete', 'lead', id, { name: lead.name });
    return { deleted: true, id };
  }

  // ---------------------------------------------------------- CRM: opportunities
  async createOpportunity(user: UserRecord, workspaceId: string, body: Body) {
    await this.gate(user.id, workspaceId, 'crm:write');
    const ts = now();
    const opportunity: Opportunity = {
      id: randomUUID(), workspaceId,
      clientId: await this.ref('client', optStr(body?.clientId, 'clientId', 100), workspaceId, 'clientId'),
      leadId: await this.ref('lead', optStr(body?.leadId, 'leadId', 100), workspaceId, 'leadId'),
      ownerId: optStr(body?.ownerId, 'ownerId', 100, user.id),
      name: str(body?.name, 'name', 200),
      stage: oneOf<OpportunityStage>(body?.stage,
        ['discovery', 'qualification', 'proposal', 'negotiation', 'won', 'lost'], 'discovery', 'stage'),
      amount: optNum(body?.amount, 'amount', 0, 1_000_000_000),
      currency: currency(body?.currency),
      probability: optNum(body?.probability, 'probability', 0, 100),
      closeDate: optDate(body?.closeDate, 'closeDate'),
      createdAt: ts, updatedAt: ts,
    };
    if (opportunity.amount !== null) opportunity.amount = round2(opportunity.amount);
    await this.put('opportunity', opportunity);
    await this.audit(workspaceId, user.id, 'crm.opportunity_create', 'opportunity', opportunity.id,
      { name: opportunity.name, stage: opportunity.stage, amount: opportunity.amount, currency: opportunity.currency });
    return { opportunity };
  }
  async listOpportunities(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'crm:read');
    return { opportunities: byCreatedAsc(await this.list<Opportunity>('opportunity', workspaceId)) };
  }
  async updateOpportunity(user: UserRecord, id: string, body: Body) {
    const opp = await this.owned<Opportunity>('opportunity', id, user, 'crm:write', 'opportunity');
    const amount = optNum(body?.amount, 'amount', 0, 1_000_000_000, opp.amount);
    const updated: Opportunity = {
      ...opp,
      clientId: body?.clientId === undefined ? opp.clientId
        : await this.ref('client', optStr(body.clientId, 'clientId', 100), opp.workspaceId, 'clientId'),
      leadId: body?.leadId === undefined ? opp.leadId
        : await this.ref('lead', optStr(body.leadId, 'leadId', 100), opp.workspaceId, 'leadId'),
      ownerId: optStr(body?.ownerId, 'ownerId', 100, opp.ownerId),
      name: body?.name === undefined ? opp.name : str(body.name, 'name', 200),
      stage: oneOf<OpportunityStage>(body?.stage,
        ['discovery', 'qualification', 'proposal', 'negotiation', 'won', 'lost'], opp.stage, 'stage'),
      amount: amount === null ? null : round2(amount),
      currency: currency(body?.currency, opp.currency),
      probability: optNum(body?.probability, 'probability', 0, 100, opp.probability),
      closeDate: optDate(body?.closeDate, 'closeDate', opp.closeDate),
      updatedAt: now(),
    };
    await this.put('opportunity', updated);
    await this.audit(opp.workspaceId, user.id, 'crm.opportunity_update', 'opportunity', id, { stage: updated.stage });
    return { opportunity: updated };
  }
  async deleteOpportunity(user: UserRecord, id: string) {
    const opp = await this.owned<Opportunity>('opportunity', id, user, 'crm:write', 'opportunity');
    await this.store.deleteBusinessEntity('opportunity', id);
    await this.audit(opp.workspaceId, user.id, 'crm.opportunity_delete', 'opportunity', id, { name: opp.name });
    return { deleted: true, id };
  }

  // ---------------------------------------------------------- CRM: proposals
  async createProposal(user: UserRecord, workspaceId: string, body: Body) {
    await this.gate(user.id, workspaceId, 'crm:write');
    const status = oneOf<ProposalStatus>(body?.status, ['draft', 'sent', 'rejected', 'expired'], 'draft', 'status');
    const lineItems = items(body?.items);
    const rate = taxRate(body?.taxRate);
    const t = totals(lineItems, rate);
    const ts = now();
    const proposal: Proposal = {
      id: randomUUID(), workspaceId,
      clientId: await this.ref('client', optStr(body?.clientId, 'clientId', 100), workspaceId, 'clientId'),
      opportunityId: await this.ref('opportunity', optStr(body?.opportunityId, 'opportunityId', 100), workspaceId, 'opportunityId'),
      title: str(body?.title, 'title', 200),
      body: optStr(body?.body, 'body', 20_000),
      status, items: lineItems, currency: currency(body?.currency), taxRate: rate,
      subtotal: t.subtotal, taxTotal: t.taxTotal, total: t.total,
      validUntil: optDate(body?.validUntil, 'validUntil'),
      sentAt: status === 'sent' ? ts : null, acceptedAt: null, projectId: null,
      createdAt: ts, updatedAt: ts,
    };
    await this.put('proposal', proposal);
    await this.audit(workspaceId, user.id, 'crm.proposal_create', 'proposal', proposal.id,
      { title: proposal.title, total: proposal.total, currency: proposal.currency });
    return { proposal };
  }
  async listProposals(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'crm:read');
    return { proposals: byCreatedAsc(await this.list<Proposal>('proposal', workspaceId)) };
  }
  async getProposal(user: UserRecord, id: string) {
    return { proposal: await this.owned<Proposal>('proposal', id, user, 'crm:read', 'proposal') };
  }
  async updateProposal(user: UserRecord, id: string, body: Body) {
    const proposal = await this.owned<Proposal>('proposal', id, user, 'crm:write', 'proposal');
    if (proposal.status === 'accepted') fail(409, 'already_accepted', 'an accepted proposal cannot be edited');
    const status = oneOf<ProposalStatus>(body?.status, ['draft', 'sent', 'rejected', 'expired'], proposal.status, 'status');
    const lineItems = items(body?.items, proposal.items);
    const rate = taxRate(body?.taxRate, proposal.taxRate);
    const t = totals(lineItems, rate);
    const updated: Proposal = {
      ...proposal,
      clientId: body?.clientId === undefined ? proposal.clientId
        : await this.ref('client', optStr(body.clientId, 'clientId', 100), proposal.workspaceId, 'clientId'),
      opportunityId: body?.opportunityId === undefined ? proposal.opportunityId
        : await this.ref('opportunity', optStr(body.opportunityId, 'opportunityId', 100), proposal.workspaceId, 'opportunityId'),
      title: body?.title === undefined ? proposal.title : str(body.title, 'title', 200),
      body: optStr(body?.body, 'body', 20_000, proposal.body),
      status, items: lineItems, currency: currency(body?.currency, proposal.currency), taxRate: rate,
      subtotal: t.subtotal, taxTotal: t.taxTotal, total: t.total,
      validUntil: optDate(body?.validUntil, 'validUntil', proposal.validUntil),
      sentAt: status === 'sent' && !proposal.sentAt ? now() : proposal.sentAt,
      updatedAt: now(),
    };
    await this.put('proposal', updated);
    await this.audit(proposal.workspaceId, user.id, 'crm.proposal_update', 'proposal', id, { status: updated.status, total: updated.total });
    return { proposal: updated };
  }
  async deleteProposal(user: UserRecord, id: string) {
    const proposal = await this.owned<Proposal>('proposal', id, user, 'crm:write', 'proposal');
    await this.store.deleteBusinessEntity('proposal', id);
    await this.audit(proposal.workspaceId, user.id, 'crm.proposal_delete', 'proposal', id, { title: proposal.title });
    return { deleted: true, id };
  }
  /**
   * Accept a proposal: creates the real delivery Project (linked to the
   * client) and, unless opted out, an issued invoice from the proposal
   * items. A second accept is a 409 — never a duplicate project.
   */
  async acceptProposal(user: UserRecord, id: string, body: Body = {}) {
    const proposal = await this.owned<Proposal>('proposal', id, user, 'crm:write', 'proposal');
    if (proposal.status === 'accepted') fail(409, 'already_accepted', 'proposal has already been accepted');
    if (proposal.status === 'rejected' || proposal.status === 'expired') {
      fail(409, 'invalid_state', `a ${proposal.status} proposal cannot be accepted`);
    }
    const ts = now();
    const project: Project = {
      id: randomUUID(), workspaceId: proposal.workspaceId, clientId: proposal.clientId,
      name: (optStr(body?.name, 'name', 160) ?? proposal.title).slice(0, 160),
      description: optStr(body?.description, 'description', 5000) ?? proposal.body ?? '',
      status: 'active', createdBy: user.id, createdAt: ts, updatedAt: ts,
    };
    await this.store.createProject(project);

    let invoice: Invoice | null = null;
    if (body?.createInvoice !== false && (proposal.items.length > 0 || body?.createInvoice === true)) {
      invoice = await this.buildInvoice(proposal.workspaceId, {
        clientId: proposal.clientId, subscriptionId: null, items: proposal.items,
        currency: proposal.currency, taxRate: proposal.taxRate, discount: 0,
        status: 'sent', dueDate: optDate(body?.invoiceDueDate, 'invoiceDueDate') ?? addDays(ts, 14),
        notes: `From proposal: ${proposal.title}`,
      });
      await this.put('invoice', invoice);
    }

    const updated: Proposal = {
      ...proposal, status: 'accepted', acceptedAt: ts, projectId: project.id, updatedAt: ts,
    };
    await this.put('proposal', updated);
    if (proposal.opportunityId) {
      const opp = await this.get<Opportunity>('opportunity', proposal.opportunityId);
      if (opp && opp.workspaceId === proposal.workspaceId && opp.stage !== 'won') {
        await this.put('opportunity', { ...opp, stage: 'won' as OpportunityStage, updatedAt: ts });
      }
    }
    await this.audit(proposal.workspaceId, user.id, 'crm.proposal_accepted', 'proposal', id,
      { projectId: project.id, invoiceId: invoice?.id ?? null, total: proposal.total, currency: proposal.currency });
    await this.notifyAdmins(proposal.workspaceId, user.id, 'crm',
      'Proposal accepted', `"${proposal.title}" was accepted; project "${project.name}" created.`,
      'proposal', id);
    try {
      void emitAutomationEvent(proposal.workspaceId, 'crm.proposal_accepted', {
        proposalId: id, projectId: project.id, clientId: proposal.clientId,
        invoiceId: invoice?.id ?? null, total: proposal.total, currency: proposal.currency,
        title: proposal.title,
      }).catch(() => undefined);
    } catch { /* automation must never break the accept */ }
    return { proposal: updated, project, invoice };
  }

  // ---------------------------------------------------------- CRM: follow-ups
  private withOverdue(followUp: FollowUp) {
    return { ...followUp, overdue: !followUp.doneAt && followUp.dueAt < now() };
  }
  async createFollowUp(user: UserRecord, workspaceId: string, body: Body) {
    await this.gate(user.id, workspaceId, 'crm:write');
    const dueAt = optDate(body?.dueAt, 'dueAt');
    if (!dueAt) fail(400, 'validation', 'dueAt is required (ISO date)');
    const ts = now();
    const followUp: FollowUp = {
      id: randomUUID(), workspaceId,
      entityType: str(body?.entityType, 'entityType', 50),
      entityId: str(body?.entityId, 'entityId', 100),
      title: str(body?.title, 'title', 200),
      dueAt: dueAt!, doneAt: optDate(body?.doneAt, 'doneAt'),
      assigneeId: optStr(body?.assigneeId, 'assigneeId', 100, user.id),
      createdAt: ts, updatedAt: ts,
    };
    await this.put('followUp', followUp);
    await this.audit(workspaceId, user.id, 'crm.follow_up_create', 'follow_up', followUp.id,
      { entityType: followUp.entityType, entityId: followUp.entityId, dueAt: followUp.dueAt });
    return { followUp: this.withOverdue(followUp) };
  }
  async listFollowUps(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'crm:read');
    const rows = await this.list<FollowUp>('followUp', workspaceId);
    rows.sort((a, b) => a.dueAt.localeCompare(b.dueAt));
    return { followUps: rows.map((f) => this.withOverdue(f)) };
  }
  async updateFollowUp(user: UserRecord, id: string, body: Body) {
    const followUp = await this.owned<FollowUp>('followUp', id, user, 'crm:write', 'follow-up');
    let doneAt = optDate(body?.doneAt, 'doneAt', followUp.doneAt);
    if (body?.done === true && !doneAt) doneAt = now();
    if (body?.done === false) doneAt = null;
    const updated: FollowUp = {
      ...followUp,
      entityType: body?.entityType === undefined ? followUp.entityType : str(body.entityType, 'entityType', 50),
      entityId: body?.entityId === undefined ? followUp.entityId : str(body.entityId, 'entityId', 100),
      title: body?.title === undefined ? followUp.title : str(body.title, 'title', 200),
      dueAt: optDate(body?.dueAt, 'dueAt', followUp.dueAt) ?? followUp.dueAt,
      doneAt,
      assigneeId: optStr(body?.assigneeId, 'assigneeId', 100, followUp.assigneeId),
      updatedAt: now(),
    };
    await this.put('followUp', updated);
    await this.audit(followUp.workspaceId, user.id, 'crm.follow_up_update', 'follow_up', id, { done: Boolean(updated.doneAt) });
    return { followUp: this.withOverdue(updated) };
  }
  async deleteFollowUp(user: UserRecord, id: string) {
    const followUp = await this.owned<FollowUp>('followUp', id, user, 'crm:write', 'follow-up');
    await this.store.deleteBusinessEntity('followUp', id);
    await this.audit(followUp.workspaceId, user.id, 'crm.follow_up_delete', 'follow_up', id, { title: followUp.title });
    return { deleted: true, id };
  }

  // ---------------------------------------------------------- CRM: report
  private async crmReportData(workspaceId: string) {
    const [clients, leads, opportunities, proposals, followUps] = await Promise.all([
      this.list<CrmClient>('client', workspaceId),
      this.list<Lead>('lead', workspaceId),
      this.list<Opportunity>('opportunity', workspaceId),
      this.list<Proposal>('proposal', workspaceId),
      this.list<FollowUp>('followUp', workspaceId),
    ]);
    const stages: OpportunityStage[] = ['discovery', 'qualification', 'proposal', 'negotiation', 'won', 'lost'];
    const byStage: Record<string, { count: number; amountByCurrency: Record<string, number> }> = {};
    for (const stage of stages) byStage[stage] = { count: 0, amountByCurrency: {} };
    const openAmountByCurrency: Record<string, number> = {};
    const wonAmountByCurrency: Record<string, number> = {};
    for (const opp of opportunities) {
      byStage[opp.stage].count += 1;
      if (opp.amount !== null) {
        const bucket = byStage[opp.stage].amountByCurrency;
        bucket[opp.currency] = round2((bucket[opp.currency] ?? 0) + opp.amount);
        if (opp.stage === 'won') wonAmountByCurrency[opp.currency] = round2((wonAmountByCurrency[opp.currency] ?? 0) + opp.amount);
        else if (opp.stage !== 'lost') openAmountByCurrency[opp.currency] = round2((openAmountByCurrency[opp.currency] ?? 0) + opp.amount);
      }
    }
    const leadsByStatus: Record<LeadStatus, number> = { new: 0, contacted: 0, qualified: 0, converted: 0, lost: 0 };
    for (const lead of leads) leadsByStatus[lead.status] += 1;
    const proposalsByStatus: Record<ProposalStatus, number> = { draft: 0, sent: 0, accepted: 0, rejected: 0, expired: 0 };
    const acceptedTotalByCurrency: Record<string, number> = {};
    for (const proposal of proposals) {
      proposalsByStatus[proposal.status] += 1;
      if (proposal.status === 'accepted') {
        acceptedTotalByCurrency[proposal.currency] = round2((acceptedTotalByCurrency[proposal.currency] ?? 0) + proposal.total);
      }
    }
    const ts = now();
    const conversionRate = leads.length ? Math.round((leadsByStatus.converted / leads.length) * 10_000) / 10_000 : 0;
    return {
      workspaceId,
      clients: { total: clients.length, active: clients.filter((c) => c.status === 'active').length },
      pipeline: { byStage, openAmountByCurrency, wonAmountByCurrency, totalOpportunities: opportunities.length },
      leads: {
        total: leads.length, byStatus: leadsByStatus, converted: leadsByStatus.converted,
        conversionRate, conversionPercent: Math.round(conversionRate * 1000) / 10,
      },
      proposals: {
        total: proposals.length, byStatus: proposalsByStatus,
        accepted: proposalsByStatus.accepted, acceptedTotalByCurrency,
      },
      followUps: {
        total: followUps.length,
        open: followUps.filter((f) => !f.doneAt).length,
        overdue: followUps.filter((f) => !f.doneAt && f.dueAt < ts).length,
        done: followUps.filter((f) => Boolean(f.doneAt)).length,
      },
    };
  }
  async crmReport(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'crm:read');
    return this.crmReportData(workspaceId);
  }

  // ---------------------------------------------------------- client portal
  /**
   * Resolve which CRM client the portal caller may see. Role `client` is
   * pinned to the client record linked by userId (a supplied clientId is
   * ignored; unlinked -> 403 portal_not_linked). Internal roles preview via
   * crm:read/crm:write and may pass clientId; without one they see every
   * client's portal-shaped data (they already have internal access).
   */
  private async resolvePortalClient(
    user: UserRecord, workspaceId: string, permission: 'portal:read' | 'portal:write', clientId?: string,
  ): Promise<{ role: WorkspaceRole; client: CrmClient | null }> {
    let role: WorkspaceRole;
    try {
      role = await this.gate(user.id, workspaceId, permission);
    } catch (e) {
      if (!(e instanceof HttpException) || e.getStatus() !== 403) throw e;
      role = await this.gate(user.id, workspaceId, permission === 'portal:write' ? 'crm:write' : 'crm:read');
    }
    const clients = await this.list<CrmClient>('client', workspaceId);
    if (role === 'client') {
      const linked = clients.find((c) => c.userId === user.id);
      if (!linked) fail(403, 'portal_not_linked', 'your account is not linked to a client record in this workspace');
      return { role, client: linked! };
    }
    if (clientId) {
      const client = clients.find((c) => c.id === clientId);
      if (!client) fail(404, 'not_found', 'client not found');
      return { role, client: client! };
    }
    return { role, client: null };
  }
  /** Portal-safe project shape: no assignees, labels, or internal tasks. */
  private async portalProjectShape(project: Project) {
    const [tasks, milestones] = await Promise.all([
      this.store.listTasks({ projectId: project.id }),
      this.store.listMilestones(project.id),
    ]);
    const doneTasks = tasks.filter((t) => t.status === 'done').length;
    return {
      id: project.id, workspaceId: project.workspaceId, clientId: project.clientId,
      name: project.name, description: project.description, status: project.status,
      createdAt: project.createdAt, updatedAt: project.updatedAt,
      progress: {
        totalTasks: tasks.length, doneTasks,
        percent: tasks.length ? Math.round((doneTasks / tasks.length) * 100) : 0,
      },
      milestones: milestones.map((m) => ({
        id: m.id, name: m.name, description: m.description, status: m.status,
        dueDate: m.dueDate, clientApprovedAt: m.clientApprovedAt, clientApprovedById: m.clientApprovedById,
      })),
      tasks: tasks.filter((t) => t.clientVisible).map((t) => ({
        id: t.id, title: t.title, description: t.description, status: t.status,
        priority: t.priority, dueDate: t.dueDate, milestoneId: t.milestoneId,
      })),
    };
  }
  async portalProjects(user: UserRecord, workspaceId: string, clientId?: string) {
    const { client } = await this.resolvePortalClient(user, workspaceId, 'portal:read', clientId);
    const projects = (await this.store.listProjects(workspaceId))
      .filter((p) => (client ? p.clientId === client.id : p.clientId !== null));
    return {
      client: client ? { id: client.id, name: client.name, company: client.company } : null,
      projects: await Promise.all(projects.map((p) => this.portalProjectShape(p))),
    };
  }
  async portalProject(user: UserRecord, projectId: string) {
    // By-id discovery on the system lane; resolvePortalClient gates next.
    const project = await runWithSystemContext(() => this.store.findProject(projectId));
    if (!project) fail(404, 'not_found', 'project not found');
    const { role, client } = await this.resolvePortalClient(user, project!.workspaceId, 'portal:read');
    if (role === 'client' && project!.clientId !== client!.id) fail(404, 'not_found', 'project not found');
    return { project: await this.portalProjectShape(project!) };
  }
  async portalRequest(user: UserRecord, projectId: string, body: Body) {
    const project = await runWithSystemContext(() => this.store.findProject(projectId));
    if (!project) fail(404, 'not_found', 'project not found');
    const { role, client } = await this.resolvePortalClient(user, project!.workspaceId, 'portal:write');
    if (role === 'client' && project!.clientId !== client!.id) fail(404, 'not_found', 'project not found');
    const siblings = (await this.store.listTasks({ projectId: project!.id })).filter((t) => t.status === 'todo');
    const ts = now();
    const task: Task = {
      id: randomUUID(), workspaceId: project!.workspaceId, projectId: project!.id,
      title: str(body?.title, 'title', 240),
      description: optStr(body?.body ?? body?.description, 'body', 5000) ?? '',
      status: 'todo', priority: 'medium', assigneeId: null, createdBy: user.id,
      sprintId: null, milestoneId: null, dueDate: null,
      position: siblings.length ? Math.max(...siblings.map((t) => t.position)) + 1000 : 1000,
      version: 1, labelIds: [], clientVisible: true, createdAt: ts, updatedAt: ts,
    };
    await this.store.createTask(task);
    await this.audit(project!.workspaceId, user.id, 'portal.request_create', 'task', task.id,
      { projectId: project!.id, clientId: client?.id ?? project!.clientId, title: task.title });
    await this.notifyAdmins(project!.workspaceId, user.id, 'crm',
      'New client request', `"${task.title}" on project "${project!.name}".`, 'task', task.id);
    return {
      task: {
        id: task.id, projectId: task.projectId, title: task.title, description: task.description,
        status: task.status, dueDate: task.dueDate, clientVisible: task.clientVisible, createdAt: task.createdAt,
      },
    };
  }
  async portalApproveMilestone(user: UserRecord, milestoneId: string) {
    // By-id discovery (milestone + its project) on the system lane;
    // resolvePortalClient gates on the discovered workspace next.
    const milestone = await runWithSystemContext(() => this.store.findMilestone(milestoneId));
    if (!milestone) fail(404, 'not_found', 'milestone not found');
    const project = await runWithSystemContext(() => this.store.findProject(milestone!.projectId));
    if (!project) fail(404, 'not_found', 'milestone not found');
    const { role, client } = await this.resolvePortalClient(user, milestone!.workspaceId, 'portal:write');
    if (role === 'client' && project!.clientId !== client!.id) fail(404, 'not_found', 'milestone not found');
    if (milestone!.clientApprovedAt) {
      return { milestone: { ...milestone!, alreadyApproved: true } };
    }
    const updated = { ...milestone!, clientApprovedAt: now(), clientApprovedById: user.id, updatedAt: now() };
    await this.store.updateMilestone(updated);
    await this.audit(milestone!.workspaceId, user.id, 'portal.milestone_approve', 'milestone', milestoneId,
      { projectId: project!.id, clientId: client?.id ?? project!.clientId });
    await this.notifyAdmins(milestone!.workspaceId, user.id, 'crm',
      'Milestone approved by client', `"${milestone!.name}" on project "${project!.name}".`,
      'milestone', milestoneId);
    return { milestone: updated };
  }
  async portalInvoices(user: UserRecord, workspaceId: string, clientId?: string) {
    const { client } = await this.resolvePortalClient(user, workspaceId, 'portal:read', clientId);
    const invoices = (await this.list<Invoice>('invoice', workspaceId))
      .filter((i) => (client ? i.clientId === client.id : i.clientId !== null));
    return { invoices: byCreatedDesc(invoices) };
  }

  // ---------------------------------------------------------- billing: plans & subscription
  /**
   * Seed the 4 default plans (only when the workspace has none) and an
   * active free subscription (when it has none). Idempotent.
   */
  async ensureDefaults(workspaceId: string): Promise<{ plans: SubscriptionPlan[]; subscription: Subscription }> {
    let plans = await this.list<SubscriptionPlan>('plan', workspaceId);
    if (!plans.length) {
      const ts = now();
      plans = DEFAULT_PLANS.map((p) => ({ ...p, limits: { ...p.limits }, features: [...p.features], id: randomUUID(), workspaceId, createdAt: ts, updatedAt: ts }));
      for (const plan of plans) await this.put('plan', plan);
    }
    let subscription = await this.currentSubscription(workspaceId);
    if (!subscription) {
      let free = plans.find((p) => p.slug === 'free' || (p.tier === 'free' && p.price === 0));
      if (!free) {
        const ts = now();
        free = { ...DEFAULT_PLANS[0], limits: { ...FREE_LIMITS }, features: [...DEFAULT_PLANS[0].features], id: randomUUID(), workspaceId, createdAt: ts, updatedAt: ts };
        await this.put('plan', free);
        plans = [...plans, free];
      }
      const ts = now();
      subscription = {
        id: randomUUID(), workspaceId, planId: free.id, status: 'active',
        provider: null, providerCustomerId: null, providerSubscriptionId: null,
        currentPeriodStart: ts, currentPeriodEnd: addMonths(ts, 1),
        cancelAtPeriodEnd: false, trialEndsAt: null, couponCode: null,
        createdAt: ts, updatedAt: ts,
      };
      await this.put('subscription', subscription);
    }
    return { plans: byCreatedAsc(plans), subscription };
  }
  private async currentSubscription(workspaceId: string): Promise<Subscription | undefined> {
    const rows = await this.list<Subscription>('subscription', workspaceId);
    return byCreatedDesc(rows)[0];
  }
  private limits(body: Body, fallback: PlanLimits): PlanLimits {
    const raw = body?.limits;
    if (raw === undefined) return { ...fallback };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(400, 'validation', 'limits must be an object');
    const out = { ...fallback };
    for (const key of ['members', 'projects', 'repositories', 'aiTokensPerMonth', 'monitors'] as const) {
      const v = (raw as Body)[key];
      if (v !== undefined) out[key] = optInt(v, `limits.${key}`, -1, 1_000_000_000, fallback[key])!;
    }
    return out;
  }
  private features(body: Body, fallback: string[]): string[] {
    if (body?.features === undefined) return [...fallback];
    if (!Array.isArray(body.features) || body.features.length > 50
      || body.features.some((f) => typeof f !== 'string' || f.length > 200)) {
      fail(400, 'validation', 'features must be an array of at most 50 strings');
    }
    return (body.features as string[]).map((f) => f.trim()).filter(Boolean);
  }
  private slug(body: Body, name: string, fallback?: string): string {
    const raw = body?.slug === undefined ? (fallback ?? name) : str(body.slug, 'slug', 60);
    const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!slug) fail(400, 'validation', 'slug must contain letters or numbers');
    return slug;
  }
  async listPlans(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'billing:read');
    const { plans } = await this.ensureDefaults(workspaceId);
    return { plans };
  }
  async createPlan(user: UserRecord, workspaceId: string, body: Body) {
    await this.gate(user.id, workspaceId, 'billing:write');
    await this.ensureDefaults(workspaceId);
    const name = str(body?.name, 'name', 120);
    const slug = this.slug(body, name);
    const existing = await this.list<SubscriptionPlan>('plan', workspaceId);
    if (existing.some((p) => p.slug === slug)) fail(409, 'slug_taken', `a plan with slug "${slug}" already exists in this workspace`);
    const price = round2(num(body?.price, 'price', 0, 1_000_000, 0));
    const ts = now();
    const plan: SubscriptionPlan = {
      id: randomUUID(), workspaceId, slug, name,
      tier: oneOf(body?.tier, ['free', 'pro', 'business', 'enterprise'] as const, price === 0 ? 'free' : 'pro', 'tier'),
      interval: oneOf(body?.interval, ['monthly', 'yearly'] as const, 'monthly', 'interval'),
      price, currency: currency(body?.currency),
      limits: this.limits(body, FREE_LIMITS),
      features: this.features(body, []),
      isActive: body?.isActive !== false,
      createdAt: ts, updatedAt: ts,
    };
    await this.put('plan', plan);
    await this.audit(workspaceId, user.id, 'billing.plan_create', 'plan', plan.id, { slug, price });
    return { plan };
  }
  async updatePlan(user: UserRecord, id: string, body: Body) {
    const plan = await this.owned<SubscriptionPlan>('plan', id, user, 'billing:write', 'plan');
    const name = body?.name === undefined ? plan.name : str(body.name, 'name', 120);
    const slug = this.slug(body, name, plan.slug);
    if (slug !== plan.slug) {
      const existing = await this.list<SubscriptionPlan>('plan', plan.workspaceId);
      if (existing.some((p) => p.id !== id && p.slug === slug)) fail(409, 'slug_taken', `a plan with slug "${slug}" already exists in this workspace`);
    }
    const updated: SubscriptionPlan = {
      ...plan, slug, name,
      tier: oneOf(body?.tier, ['free', 'pro', 'business', 'enterprise'] as const, plan.tier, 'tier'),
      interval: oneOf(body?.interval, ['monthly', 'yearly'] as const, plan.interval, 'interval'),
      price: round2(num(body?.price, 'price', 0, 1_000_000, plan.price)),
      currency: currency(body?.currency, plan.currency),
      limits: this.limits(body, plan.limits),
      features: this.features(body, plan.features),
      isActive: body?.isActive === undefined ? plan.isActive : body.isActive === true,
      updatedAt: now(),
    };
    await this.put('plan', updated);
    await this.audit(plan.workspaceId, user.id, 'billing.plan_update', 'plan', id, { slug, price: updated.price });
    return { plan: updated };
  }
  async deletePlan(user: UserRecord, id: string) {
    const plan = await this.owned<SubscriptionPlan>('plan', id, user, 'billing:write', 'plan');
    const subscriptions = await this.list<Subscription>('subscription', plan.workspaceId);
    if (subscriptions.some((s) => s.planId === id)) {
      fail(409, 'plan_in_use', 'this plan is in use by the workspace subscription and cannot be deleted');
    }
    await this.store.deleteBusinessEntity('plan', id);
    await this.audit(plan.workspaceId, user.id, 'billing.plan_delete', 'plan', id, { slug: plan.slug });
    return { deleted: true, id };
  }
  private async usage(workspaceId: string) {
    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);
    const [members, projects, repositories, monitors, aiUsage] = await Promise.all([
      this.store.listMembers(workspaceId),
      this.store.listProjects(workspaceId),
      this.store.listRepositories(workspaceId),
      this.store.listMonitors(workspaceId),
      this.store.listAiUsage(workspaceId, monthStart.toISOString()),
    ]);
    const aiTokens = aiUsage.reduce((sum, u) => sum + u.inputTokens + u.outputTokens, 0);
    return {
      members: members.filter((m) => m.role !== 'client').length,
      projects: projects.length,
      repositories: repositories.length,
      monitors: monitors.length,
      aiTokens, aiTokensPerMonth: aiTokens,
    };
  }
  async getSubscription(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'billing:read');
    const { plans, subscription } = await this.ensureDefaults(workspaceId);
    const plan = plans.find((p) => p.id === subscription.planId) ?? null;
    return { subscription, plan, usage: await this.usage(workspaceId), limits: plan?.limits ?? { ...FREE_LIMITS } };
  }
  /**
   * Subscribe / change plan. Free (or fully discounted) -> active; paid ->
   * 14-day trial with an issued invoice for the discounted price. Manual
   * payment is recorded against that invoice; Stripe checkout activates
   * via webhook instead. One subscription record per workspace (replaced).
   */
  private async subscribeInternal(user: UserRecord, workspaceId: string, body: Body, action: string) {
    await this.gate(user.id, workspaceId, 'billing:write');
    const { plans, subscription: existing } = await this.ensureDefaults(workspaceId);
    const planId = str(body?.planId, 'planId', 100);
    const plan = plans.find((p) => p.id === planId);
    if (!plan) fail(404, 'not_found', 'plan not found');
    if (!plan!.isActive) fail(400, 'validation', 'plan is not active');

    let coupon: Coupon | null = null;
    let discount = 0;
    const couponCode = optStr(body?.couponCode, 'couponCode', 50);
    if (couponCode) {
      const code = couponCode.toUpperCase();
      coupon = (await this.list<Coupon>('coupon', workspaceId)).find((c) => c.code === code) ?? null;
      if (!coupon || !coupon.isActive) fail(400, 'invalid_coupon', 'coupon is not valid');
      if (coupon!.expiresAt && coupon!.expiresAt < now()) fail(400, 'invalid_coupon', 'coupon has expired');
      if (coupon!.maxRedemptions !== null && coupon!.redeemedCount >= coupon!.maxRedemptions) {
        fail(400, 'invalid_coupon', 'coupon has reached its redemption limit');
      }
      if (coupon!.amountOff !== null && coupon!.currency !== plan!.currency) {
        fail(400, 'invalid_coupon', `coupon currency ${coupon!.currency} does not match plan currency ${plan!.currency}`);
      }
      if (coupon!.percentOff !== null) discount = round2((plan!.price * coupon!.percentOff) / 100);
      if (coupon!.amountOff !== null) discount = round2(discount + coupon!.amountOff);
      discount = Math.min(discount, plan!.price);
    }

    const ts = now();
    const due = round2(plan!.price - discount);
    const isFree = plan!.price === 0 || due === 0;
    const trialEndsAt = isFree ? null : addDays(ts, 14);
    const subscription: Subscription = {
      id: existing.id, workspaceId, planId: plan!.id,
      status: isFree ? 'active' : 'trialing',
      provider: null, providerCustomerId: null, providerSubscriptionId: null,
      currentPeriodStart: ts,
      currentPeriodEnd: isFree ? addMonths(ts, plan!.interval === 'yearly' ? 12 : 1) : trialEndsAt,
      cancelAtPeriodEnd: false, trialEndsAt,
      couponCode: coupon?.code ?? null,
      createdAt: existing.createdAt, updatedAt: ts,
    };
    await this.put('subscription', subscription);

    let invoice: Invoice | null = null;
    if (plan!.price > 0) {
      invoice = await this.buildInvoice(workspaceId, {
        clientId: null, subscriptionId: subscription.id,
        items: [{ description: `${plan!.name} plan (${plan!.interval})`, quantity: 1, unitPrice: plan!.price }],
        currency: plan!.currency, taxRate: 0, discount,
        status: due === 0 ? 'paid' : 'sent',
        dueDate: due === 0 ? ts : addDays(ts, 14),
        notes: coupon ? `Coupon ${coupon.code} applied` : null,
      });
      if (due === 0) { invoice.amountPaid = invoice.total; invoice.paidAt = ts; }
      await this.put('invoice', invoice);
    }
    if (coupon) {
      await this.put('coupon', { ...coupon, redeemedCount: coupon.redeemedCount + 1, updatedAt: ts });
    }
    await this.audit(workspaceId, user.id, action, 'subscription', subscription.id,
      { planId: plan!.id, slug: plan!.slug, status: subscription.status, invoiceId: invoice?.id ?? null, couponCode: coupon?.code ?? null });
    await this.notifyAdmins(workspaceId, user.id, 'billing',
      'Subscription updated', `Workspace is now on the ${plan!.name} plan (${subscription.status}).`,
      'subscription', subscription.id);
    return { subscription, plan: plan!, invoice };
  }
  async subscribe(user: UserRecord, workspaceId: string, body: Body) {
    return this.subscribeInternal(user, workspaceId, body, 'billing.subscribe');
  }
  async changeSubscription(user: UserRecord, workspaceId: string, body: Body) {
    return this.subscribeInternal(user, workspaceId, body, 'billing.change');
  }
  async cancelSubscription(user: UserRecord, workspaceId: string, body: Body = {}) {
    await this.gate(user.id, workspaceId, 'billing:write');
    const { plans, subscription } = await this.ensureDefaults(workspaceId);
    const immediate = body?.immediate === true;
    // Non-immediate: access continues to period end, then the workspace
    // reverts to the free plan (documented behaviour; the revert itself is
    // applied by entitlement checks once status is cancelled/expired).
    const updated: Subscription = {
      ...subscription,
      status: immediate ? 'cancelled' : subscription.status,
      cancelAtPeriodEnd: !immediate,
      updatedAt: now(),
    };
    await this.put('subscription', updated);
    await this.audit(workspaceId, user.id, 'billing.cancel', 'subscription', subscription.id, { immediate });
    await this.notifyAdmins(workspaceId, user.id, 'billing',
      'Subscription cancellation', immediate ? 'Subscription cancelled immediately.' : 'Subscription will cancel at period end.',
      'subscription', subscription.id);
    return { subscription: updated, plan: plans.find((p) => p.id === updated.planId) ?? null };
  }

  // ---------------------------------------------------------- billing: coupons
  async createCoupon(user: UserRecord, workspaceId: string, body: Body) {
    await this.gate(user.id, workspaceId, 'billing:write');
    const code = str(body?.code, 'code', 50).toUpperCase();
    if (!/^[A-Z0-9_-]{2,50}$/.test(code)) fail(400, 'validation', 'code must be 2-50 chars of A-Z, 0-9, - or _');
    const existing = await this.list<Coupon>('coupon', workspaceId);
    if (existing.some((c) => c.code === code)) fail(409, 'code_taken', `a coupon with code "${code}" already exists in this workspace`);
    const percentOff = optNum(body?.percentOff, 'percentOff', 0.0001, 100);
    const amountOffRaw = optNum(body?.amountOff, 'amountOff', 0.0001, 1_000_000);
    if (percentOff === null && amountOffRaw === null) fail(400, 'validation', 'percentOff or amountOff is required');
    const ts = now();
    const coupon: Coupon = {
      id: randomUUID(), workspaceId, code,
      percentOff, amountOff: amountOffRaw === null ? null : round2(amountOffRaw),
      currency: currency(body?.currency),
      maxRedemptions: optInt(body?.maxRedemptions, 'maxRedemptions', 1, 1_000_000),
      redeemedCount: 0,
      expiresAt: optDate(body?.expiresAt, 'expiresAt'),
      isActive: body?.isActive !== false,
      createdAt: ts, updatedAt: ts,
    };
    await this.put('coupon', coupon);
    await this.audit(workspaceId, user.id, 'billing.coupon_create', 'coupon', coupon.id, { code });
    return { coupon };
  }
  async listCoupons(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'billing:read');
    return { coupons: byCreatedAsc(await this.list<Coupon>('coupon', workspaceId)) };
  }
  async deleteCoupon(user: UserRecord, id: string) {
    const coupon = await this.owned<Coupon>('coupon', id, user, 'billing:write', 'coupon');
    await this.store.deleteBusinessEntity('coupon', id);
    await this.audit(coupon.workspaceId, user.id, 'billing.coupon_delete', 'coupon', id, { code: coupon.code });
    return { deleted: true, id };
  }

  // ---------------------------------------------------------- billing: invoices & payments
  private async buildInvoice(workspaceId: string, input: {
    clientId: string | null; subscriptionId: string | null; items: LineItem[];
    currency: string; taxRate: number; discount: number;
    status: Invoice['status']; dueDate: string | null; notes: string | null; number?: string;
  }): Promise<Invoice> {
    const existing = await this.list<Invoice>('invoice', workspaceId);
    let number = input.number;
    if (number) {
      if (existing.some((i) => i.number === number)) fail(409, 'number_taken', `invoice number "${number}" already exists in this workspace`);
    } else {
      const year = new Date().getUTCFullYear();
      let n = existing.length + 1;
      number = `INV-${year}-${String(n).padStart(4, '0')}`;
      while (existing.some((i) => i.number === number)) {
        n += 1;
        number = `INV-${year}-${String(n).padStart(4, '0')}`;
      }
    }
    const t = totals(input.items, input.taxRate, input.discount);
    const ts = now();
    return {
      id: randomUUID(), workspaceId, clientId: input.clientId, subscriptionId: input.subscriptionId,
      number, status: input.status, currency: input.currency, items: input.items,
      subtotal: t.subtotal, discount: t.discount, taxRate: input.taxRate, taxTotal: t.taxTotal,
      total: t.total, amountPaid: 0,
      issuedAt: input.status === 'draft' ? null : ts,
      dueDate: input.dueDate, paidAt: null, notes: input.notes,
      createdAt: ts, updatedAt: ts,
    };
  }
  async createInvoice(user: UserRecord, workspaceId: string, body: Body) {
    await this.gate(user.id, workspaceId, 'billing:write');
    const invoice = await this.buildInvoice(workspaceId, {
      clientId: await this.ref('client', optStr(body?.clientId, 'clientId', 100), workspaceId, 'clientId'),
      subscriptionId: await this.ref('subscription', optStr(body?.subscriptionId, 'subscriptionId', 100), workspaceId, 'subscriptionId'),
      items: items(body?.items),
      currency: currency(body?.currency),
      taxRate: taxRate(body?.taxRate),
      discount: round2(num(body?.discount, 'discount', 0, 1_000_000_000, 0)),
      status: oneOf(body?.status, ['draft', 'sent'] as const, 'draft', 'status'),
      dueDate: optDate(body?.dueDate, 'dueDate'),
      notes: optStr(body?.notes, 'notes', 5000),
      number: optStr(body?.number, 'number', 50) ?? undefined,
    });
    await this.put('invoice', invoice);
    await this.audit(workspaceId, user.id, 'billing.invoice_create', 'invoice', invoice.id,
      { number: invoice.number, total: invoice.total, currency: invoice.currency, status: invoice.status });
    return { invoice };
  }
  async listInvoices(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'billing:read');
    return { invoices: byCreatedDesc(await this.list<Invoice>('invoice', workspaceId)) };
  }
  async getInvoice(user: UserRecord, id: string) {
    const invoice = await this.owned<Invoice>('invoice', id, user, 'billing:read', 'invoice');
    const payments = (await this.list<Payment>('payment', invoice.workspaceId)).filter((p) => p.invoiceId === id);
    return { invoice, payments: byCreatedDesc(payments) };
  }
  async updateInvoice(user: UserRecord, id: string, body: Body) {
    const invoice = await this.owned<Invoice>('invoice', id, user, 'billing:write', 'invoice');
    if (invoice.status === 'paid') fail(409, 'invoice_paid', 'a paid invoice cannot be edited');
    if (invoice.status === 'void') fail(409, 'invoice_void', 'a void invoice cannot be edited');
    const transitions: Record<string, Invoice['status'][]> = {
      draft: ['draft', 'sent', 'void'],
      sent: ['sent', 'overdue', 'void'],
      overdue: ['overdue', 'sent', 'void'],
      partially_paid: ['partially_paid', 'overdue', 'void'],
    };
    const status = oneOf<Invoice['status']>(body?.status,
      ['draft', 'sent', 'paid', 'overdue', 'void', 'partially_paid'], invoice.status, 'status');
    if (!transitions[invoice.status]?.includes(status)) {
      fail(409, 'invalid_transition', `invoice cannot move from ${invoice.status} to ${status} (record a payment to mark it paid)`);
    }
    const lineItems = items(body?.items, invoice.items);
    const rate = taxRate(body?.taxRate, invoice.taxRate);
    const discount = round2(num(body?.discount, 'discount', 0, 1_000_000_000, invoice.discount));
    const t = totals(lineItems, rate, discount);
    if (t.total < invoice.amountPaid) fail(400, 'validation', 'invoice total cannot be less than the amount already paid');
    const updated: Invoice = {
      ...invoice,
      clientId: body?.clientId === undefined ? invoice.clientId
        : await this.ref('client', optStr(body.clientId, 'clientId', 100), invoice.workspaceId, 'clientId'),
      status, items: lineItems, currency: currency(body?.currency, invoice.currency),
      taxRate: rate, subtotal: t.subtotal, discount: t.discount, taxTotal: t.taxTotal, total: t.total,
      issuedAt: status !== 'draft' && !invoice.issuedAt ? now() : invoice.issuedAt,
      dueDate: optDate(body?.dueDate, 'dueDate', invoice.dueDate),
      notes: optStr(body?.notes, 'notes', 5000, invoice.notes),
      updatedAt: now(),
    };
    await this.put('invoice', updated);
    await this.audit(invoice.workspaceId, user.id, 'billing.invoice_update', 'invoice', id,
      { number: invoice.number, from: invoice.status, to: status, total: updated.total });
    return { invoice: updated };
  }
  /** Manual/offline payment against an invoice (bank transfer, cash, ...). */
  async recordPayment(user: UserRecord, invoiceId: string, body: Body) {
    const invoice = await this.owned<Invoice>('invoice', invoiceId, user, 'billing:write', 'invoice');
    if (invoice.status === 'void') fail(409, 'invoice_void', 'cannot record a payment on a void invoice');
    if (invoice.status === 'draft') fail(409, 'invoice_draft', 'send the invoice before recording a payment');
    const amount = round2(num(body?.amount, 'amount', 0.0001, 1_000_000_000, 0));
    if (amount <= 0) fail(400, 'validation', 'amount must be greater than 0');
    if (body?.currency !== undefined && currency(body.currency) !== invoice.currency) {
      fail(400, 'validation', `payment currency must match invoice currency ${invoice.currency}`);
    }
    const amountPaid = round2(invoice.amountPaid + amount);
    if (amountPaid > invoice.total) {
      fail(400, 'overpayment', `payment of ${amount} exceeds the outstanding balance ${round2(invoice.total - invoice.amountPaid)} ${invoice.currency}`);
    }
    const ts = now();
    const paidAt = optDate(body?.paidAt, 'paidAt') ?? ts;
    const payment: Payment = {
      id: randomUUID(), workspaceId: invoice.workspaceId, invoiceId,
      subscriptionId: invoice.subscriptionId,
      amount, currency: invoice.currency,
      method: optStr(body?.method, 'method', 50) ?? 'manual',
      status: 'recorded',
      reference: optStr(body?.reference, 'reference', 200),
      note: optStr(body?.note, 'note', 1000),
      paidAt, createdAt: ts,
    };
    await this.put('payment', payment);
    const settled = amountPaid >= invoice.total;
    const updated: Invoice = {
      ...invoice, amountPaid,
      status: settled ? 'paid' : 'partially_paid',
      paidAt: settled ? paidAt : invoice.paidAt,
      updatedAt: ts,
    };
    await this.put('invoice', updated);
    await this.audit(invoice.workspaceId, user.id, 'billing.payment_record', 'payment', payment.id,
      { invoiceId, number: invoice.number, amount, currency: invoice.currency, method: payment.method, invoiceStatus: updated.status });
    await this.notifyAdmins(invoice.workspaceId, user.id, 'billing',
      'Payment recorded', `${amount} ${invoice.currency} recorded for invoice ${invoice.number} (${updated.status}).`,
      'invoice', invoiceId);
    return { payment, invoice: updated };
  }
  async listPayments(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'billing:read');
    return { payments: byCreatedDesc(await this.list<Payment>('payment', workspaceId)) };
  }

  // ---------------------------------------------------------- billing: Stripe
  /**
   * Hosted Stripe Checkout session (mode=payment, inline price_data).
   * Card data never touches this API. Without STRIPE_SECRET_KEY the
   * endpoint is honestly 503 payment_not_configured.
   */
  async checkout(user: UserRecord, workspaceId: string, body: Body) {
    await this.gate(user.id, workspaceId, 'billing:write');
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) fail(503, 'payment_not_configured', 'Stripe is not configured (set STRIPE_SECRET_KEY); use manual payments instead');
    const { plans } = await this.ensureDefaults(workspaceId);
    const planId = str(body?.planId, 'planId', 100);
    const plan = plans.find((p) => p.id === planId);
    if (!plan) fail(404, 'not_found', 'plan not found');

    let amount = plan!.price;
    let chargeCurrency = plan!.currency;
    let productName = `${plan!.name} plan (${plan!.interval})`;
    let invoiceId: string | null = null;
    if (body?.invoiceId !== undefined && body.invoiceId !== null) {
      const invoice = await this.get<Invoice>('invoice', str(body.invoiceId, 'invoiceId', 100));
      if (!invoice || invoice.workspaceId !== workspaceId) fail(404, 'not_found', 'invoice not found');
      if (invoice!.status === 'paid' || invoice!.status === 'void') fail(409, 'invalid_state', `invoice is ${invoice!.status}`);
      amount = round2(invoice!.total - invoice!.amountPaid);
      chargeCurrency = invoice!.currency;
      productName = `Invoice ${invoice!.number}`;
      invoiceId = invoice!.id;
    }
    if (amount <= 0) fail(400, 'validation', 'nothing to charge: amount is 0 (subscribe directly instead)');

    const appBase = (process.env.APP_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
    const form = new URLSearchParams({
      mode: 'payment',
      success_url: process.env.STRIPE_SUCCESS_URL ?? `${appBase}/billing/success`,
      cancel_url: process.env.STRIPE_CANCEL_URL ?? `${appBase}/billing/cancel`,
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': chargeCurrency.toLowerCase(),
      'line_items[0][price_data][unit_amount]': String(Math.round(amount * 100)),
      'line_items[0][price_data][product_data][name]': productName,
      'metadata[workspaceId]': workspaceId,
      'metadata[planId]': plan!.id,
      'metadata[userId]': user.id,
    });
    if (invoiceId) form.set('metadata[invoiceId]', invoiceId);
    const baseUrl = (process.env.STRIPE_API_BASE_URL ?? 'https://api.stripe.com').replace(/\/$/, '');
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/v1/checkout/sessions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secretKey}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      fail(502, 'payment_provider_error', `Stripe checkout request failed: ${(e as Error).message}`);
    }
    const data = (await res!.json().catch(() => ({}))) as { id?: string; url?: string; error?: { message?: string } };
    if (!res!.ok || !data.url || !data.id) {
      fail(502, 'payment_provider_error', `Stripe checkout failed${data.error?.message ? `: ${data.error.message}` : ` (HTTP ${res!.status})`}`);
    }
    await this.audit(workspaceId, user.id, 'billing.checkout_create', 'subscription', null,
      { planId: plan!.id, invoiceId, amount, currency: chargeCurrency, sessionId: data.id });
    return { url: data.url, sessionId: data.id };
  }

  /**
   * Stripe webhook. Verifies the stripe-signature HMAC over the raw body
   * (5-minute tolerance, timing-safe compare) before trusting anything.
   * checkout.session.completed activates the subscription and records the
   * payment; idempotent by payment reference = checkout session id.
   */
  async stripeWebhook(rawBody: Buffer, headers: Record<string, string | undefined>) {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) fail(503, 'payment_not_configured', 'Stripe webhooks are not configured (set STRIPE_WEBHOOK_SECRET)');
    const signature = headers['stripe-signature'] ?? headers['Stripe-Signature'];
    if (!signature) fail(400, 'invalid_signature', 'missing stripe-signature header');
    let timestamp = '';
    const signatures: string[] = [];
    for (const part of signature!.split(',')) {
      const [key, value] = part.split('=', 2).map((s) => s?.trim());
      if (key === 't' && value) timestamp = value;
      if (key === 'v1' && value) signatures.push(value);
    }
    const tsSeconds = Number(timestamp);
    if (!timestamp || !Number.isFinite(tsSeconds) || !signatures.length) {
      fail(400, 'invalid_signature', 'malformed stripe-signature header');
    }
    if (Math.abs(Date.now() / 1000 - tsSeconds) > 300) {
      fail(400, 'invalid_signature', 'stripe-signature timestamp outside the 5-minute tolerance');
    }
    const expected = createHmac('sha256', secret!).update(`${timestamp}.`).update(rawBody).digest();
    const verified = signatures.some((sig) => {
      const candidate = Buffer.from(sig, 'hex');
      return candidate.length === expected.length && timingSafeEqual(candidate, expected);
    });
    if (!verified) fail(400, 'invalid_signature', 'stripe-signature verification failed');

    let event: { type?: string; data?: { object?: Record<string, unknown> } };
    try { event = JSON.parse(rawBody.toString('utf8')); }
    catch { fail(400, 'validation', 'webhook body must be JSON'); }
    if (event!.type !== 'checkout.session.completed') return { received: true, ignored: true };
    // Phase 10 RLS lane: signature verified above; a payment webhook has
    // no user/tenant session, so the database work runs on the explicit
    // system lane (same as the GitHub/GitLab webhooks). The workspace is
    // taken from Stripe-signed metadata and every write is scoped to it.
    return runWithSystemContext(() => this.stripeCheckoutCompleted(event!));
  }

  private async stripeCheckoutCompleted(event: { data?: { object?: Record<string, unknown> } }) {

    const session = (event!.data?.object ?? {}) as Record<string, unknown>;
    const metadata = (session.metadata ?? {}) as Record<string, unknown>;
    const workspaceId = typeof metadata.workspaceId === 'string' ? metadata.workspaceId : '';
    const planId = typeof metadata.planId === 'string' ? metadata.planId : '';
    const sessionId = typeof session.id === 'string' ? session.id : '';
    if (!workspaceId || !planId || !sessionId) return { received: true, ignored: true };
    if (!(await this.store.findWorkspace(workspaceId))) return { received: true, ignored: true };

    const existingPayments = await this.list<Payment>('payment', workspaceId);
    if (existingPayments.some((p) => p.reference === sessionId)) {
      return { received: true, duplicate: true };
    }
    const { plans, subscription: existing } = await this.ensureDefaults(workspaceId);
    const plan = plans.find((p) => p.id === planId);
    if (!plan) return { received: true, ignored: true };

    const ts = now();
    const subscription: Subscription = {
      ...existing, planId: plan!.id, status: 'active', provider: 'stripe',
      providerCustomerId: typeof session.customer === 'string' ? session.customer : existing.providerCustomerId,
      providerSubscriptionId: typeof session.subscription === 'string' ? session.subscription : null,
      currentPeriodStart: ts,
      currentPeriodEnd: addMonths(ts, plan!.interval === 'yearly' ? 12 : 1),
      cancelAtPeriodEnd: false, trialEndsAt: null, updatedAt: ts,
    };
    await this.put('subscription', subscription);

    const invoiceId = typeof metadata.invoiceId === 'string' && metadata.invoiceId ? metadata.invoiceId : null;
    const amount = typeof session.amount_total === 'number' ? round2(session.amount_total / 100) : plan!.price;
    const payment: Payment = {
      id: randomUUID(), workspaceId, invoiceId, subscriptionId: subscription.id,
      amount,
      currency: typeof session.currency === 'string' ? session.currency.toUpperCase() : plan!.currency,
      method: 'stripe', status: 'succeeded', reference: sessionId,
      note: 'Stripe Checkout', paidAt: ts, createdAt: ts,
    };
    await this.put('payment', payment);

    if (invoiceId) {
      const invoice = await this.get<Invoice>('invoice', invoiceId);
      if (invoice && invoice.workspaceId === workspaceId && invoice.status !== 'paid' && invoice.status !== 'void') {
        await this.put('invoice', {
          ...invoice, amountPaid: invoice.total, status: 'paid' as const, paidAt: ts, updatedAt: ts,
        });
      }
    }
    await this.audit(workspaceId, null, 'billing.stripe_checkout_completed', 'subscription', subscription.id,
      { planId: plan!.id, sessionId, amount, currency: payment.currency, invoiceId });
    await this.notifyAdmins(workspaceId, null, 'billing',
      'Payment received via Stripe', `${amount} ${payment.currency} received; ${plan!.name} plan is active.`,
      'subscription', subscription.id);
    return { received: true, subscriptionId: subscription.id, paymentId: payment.id };
  }

  /**
   * Plan-limit gate called by the coordinator before creating a member /
   * project / repository / monitor. Limit -1 means unlimited. A cancelled
   * or expired subscription falls back to free-plan limits.
   */
  async assertEntitlement(
    workspaceId: string,
    metric: 'members' | 'projects' | 'repositories' | 'monitors',
    currentCount: number,
  ): Promise<void> {
    const { plans, subscription } = await this.ensureDefaults(workspaceId);
    let plan = plans.find((p) => p.id === subscription.planId);
    if (subscription.status === 'cancelled' || subscription.status === 'expired') {
      plan = plans.find((p) => p.tier === 'free' && p.price === 0) ?? plan;
    }
    const limit = plan?.limits[metric] ?? FREE_LIMITS[metric];
    if (limit !== -1 && currentCount >= limit) {
      fail(402, 'plan_limit_exceeded',
        `${metric} limit reached: the ${plan?.name ?? 'current'} plan allows ${limit} ${metric} (currently ${currentCount}). Upgrade the plan to add more.`);
    }
  }

  // ---------------------------------------------------------- reports
  private range(query: Record<string, string | undefined>) {
    const parse = (v: string | undefined, field: string, endOfDay: boolean): string | null => {
      if (!v) return null;
      const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) && endOfDay ? `${v}T23:59:59.999Z` : v);
      if (Number.isNaN(d.getTime())) fail(400, 'validation', `${field} must be a valid ISO date`);
      return d.toISOString();
    };
    return { from: parse(query?.from, 'from', false), to: parse(query?.to, 'to', true) };
  }
  async reportSummary(user: UserRecord, workspaceId: string, query: Record<string, string | undefined> = {}) {
    await this.gate(user.id, workspaceId, 'reports:read');
    const { from, to } = this.range(query ?? {});
    const inRange = (iso: string | null | undefined) =>
      Boolean(iso) && (!from || iso! >= from) && (!to || iso! <= to);
    const projectId = query?.projectId || null;
    if (projectId) {
      const project = await this.store.findProject(projectId);
      if (!project || project.workspaceId !== workspaceId) fail(404, 'not_found', 'project not found');
    }

    const [allProjects, allTasks, members, findings, aiUsage, invoices, payments, crm] = await Promise.all([
      this.store.listProjects(workspaceId),
      this.store.listTasks({ workspaceId }),
      this.store.listMembers(workspaceId),
      this.store.listSecurityFindings(workspaceId, {}),
      this.store.listAiUsage(workspaceId, from ?? '1970-01-01T00:00:00.000Z'),
      this.list<Invoice>('invoice', workspaceId),
      this.list<Payment>('payment', workspaceId),
      this.crmReportData(workspaceId),
    ]);
    const projects = projectId ? allProjects.filter((p) => p.id === projectId) : allProjects;
    const tasks = projectId ? allTasks.filter((t) => t.projectId === projectId) : allTasks;

    const projectsByStatus: Record<string, number> = { active: 0, on_hold: 0, completed: 0, archived: 0 };
    const projectItems = projects.map((p) => {
      projectsByStatus[p.status] = (projectsByStatus[p.status] ?? 0) + 1;
      const own = tasks.filter((t) => t.projectId === p.id);
      const done = own.filter((t) => t.status === 'done').length;
      return {
        id: p.id, name: p.name, status: p.status, clientId: p.clientId,
        totalTasks: own.length, doneTasks: done,
        progressPercent: own.length ? Math.round((done / own.length) * 100) : 0,
      };
    });
    const averageProgress = projectItems.length
      ? Math.round((projectItems.reduce((s, p) => s + p.progressPercent, 0) / projectItems.length) * 10) / 10
      : 0;

    const tasksByStatus: Record<string, number> = { todo: 0, in_progress: 0, in_review: 0, done: 0 };
    const tasksByPriority: Record<string, number> = { low: 0, medium: 0, high: 0, critical: 0 };
    for (const t of tasks) {
      tasksByStatus[t.status] = (tasksByStatus[t.status] ?? 0) + 1;
      tasksByPriority[t.priority] = (tasksByPriority[t.priority] ?? 0) + 1;
    }
    const ts = now();

    const membersByRole: Record<string, number> = {};
    for (const m of members) membersByRole[m.role] = (membersByRole[m.role] ?? 0) + 1;
    const perAssignee = new Map<string, { userId: string; total: number; done: number; open: number }>();
    let unassigned = 0;
    for (const t of tasks) {
      if (!t.assigneeId) { unassigned += 1; continue; }
      const row = perAssignee.get(t.assigneeId) ?? { userId: t.assigneeId, total: 0, done: 0, open: 0 };
      row.total += 1;
      if (t.status === 'done') row.done += 1; else row.open += 1;
      perAssignee.set(t.assigneeId, row);
    }
    // Assignee display names: User is self-only under RLS, so resolve
    // names for this workspace's assignees (already gated reports:read,
    // ids come from this tenant's tasks) on a narrow system lane,
    // name only — same pattern as the comment author-name join.
    const tasksPerAssignee = await Promise.all([...perAssignee.values()].map(async (row) => ({
      ...row,
      name: (await runWithSystemContext(() => this.store.findUserById(row.userId)))?.name ?? null,
    })));

    const openBySeverity: Record<string, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
    const findingsByStatus: Record<string, number> = { open: 0, acknowledged: 0, resolved: 0, false_positive: 0 };
    for (const f of findings) {
      findingsByStatus[f.status] = (findingsByStatus[f.status] ?? 0) + 1;
      if (f.status === 'open') openBySeverity[f.severity] = (openBySeverity[f.severity] ?? 0) + 1;
    }

    const aiInRange = aiUsage.filter((u) => inRange(u.createdAt));
    const aiByFeature: Record<string, { tokens: number; costUsd: number; calls: number }> = {};
    for (const u of aiInRange) {
      const row = aiByFeature[u.feature] ?? { tokens: 0, costUsd: 0, calls: 0 };
      row.tokens += u.inputTokens + u.outputTokens;
      row.costUsd = Math.round((row.costUsd + u.costUsd) * 10_000) / 10_000;
      row.calls += 1;
      aiByFeature[u.feature] = row;
    }

    const paidByCurrency: Record<string, number> = {};
    const outstandingByCurrency: Record<string, number> = {};
    const invoicesByStatus: Record<string, number> = {};
    for (const invoice of invoices) {
      invoicesByStatus[invoice.status] = (invoicesByStatus[invoice.status] ?? 0) + 1;
      if (invoice.amountPaid > 0 && invoice.status !== 'void') {
        paidByCurrency[invoice.currency] = round2((paidByCurrency[invoice.currency] ?? 0) + invoice.amountPaid);
      }
      if (['sent', 'overdue', 'partially_paid'].includes(invoice.status)) {
        outstandingByCurrency[invoice.currency] = round2(
          (outstandingByCurrency[invoice.currency] ?? 0) + Math.max(0, invoice.total - invoice.amountPaid));
      }
    }
    const paymentsInRange = payments.filter((p) => inRange(p.paidAt));
    const paymentsByCurrency: Record<string, number> = {};
    for (const p of paymentsInRange) {
      paymentsByCurrency[p.currency] = round2((paymentsByCurrency[p.currency] ?? 0) + p.amount);
    }

    return {
      workspaceId, generatedAt: ts, range: { from, to }, projectId,
      projects: { total: projects.length, byStatus: projectsByStatus, averageProgress, items: projectItems },
      tasks: {
        total: tasks.length, byStatus: tasksByStatus, byPriority: tasksByPriority,
        overdue: tasks.filter((t) => t.status !== 'done' && t.dueDate && t.dueDate < ts).length,
        // No completedAt column on tasks: done + updatedAt in range is the
        // honest proxy, labelled as such.
        completedInRange: tasks.filter((t) => t.status === 'done' && inRange(t.updatedAt)).length,
        createdInRange: tasks.filter((t) => inRange(t.createdAt)).length,
      },
      team: { members: members.length, byRole: membersByRole, tasksPerAssignee, unassignedTasks: unassigned },
      security: { totalFindings: findings.length, openBySeverity, byStatus: findingsByStatus },
      ai: {
        calls: aiInRange.length,
        inputTokens: aiInRange.reduce((s, u) => s + u.inputTokens, 0),
        outputTokens: aiInRange.reduce((s, u) => s + u.outputTokens, 0),
        tokens: aiInRange.reduce((s, u) => s + u.inputTokens + u.outputTokens, 0),
        costUsd: Math.round(aiInRange.reduce((s, u) => s + u.costUsd, 0) * 10_000) / 10_000,
        byFeature: aiByFeature,
      },
      revenue: {
        invoicesByStatus, paidByCurrency, outstandingByCurrency,
        paymentsInRange: { count: paymentsInRange.length, byCurrency: paymentsByCurrency },
      },
      crm,
    };
  }
  async reportExport(user: UserRecord, workspaceId: string, query: Record<string, string | undefined> = {}) {
    const summary = await this.reportSummary(user, workspaceId, query ?? {});
    const format = (query?.format ?? 'json').toLowerCase();
    if (format === 'json') return summary;
    if (format !== 'csv') fail(400, 'validation', 'format must be csv or json');
    const esc = (v: unknown) => {
      const s = String(v ?? '');
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows: Array<[string, string, unknown]> = [
      ['meta', 'workspaceId', summary.workspaceId],
      ['meta', 'generatedAt', summary.generatedAt],
      ['meta', 'from', summary.range.from ?? ''],
      ['meta', 'to', summary.range.to ?? ''],
      ['projects', 'total', summary.projects.total],
      ['projects', 'averageProgress', summary.projects.averageProgress],
    ];
    for (const [k, v] of Object.entries(summary.projects.byStatus)) rows.push(['projects.byStatus', k, v]);
    rows.push(['tasks', 'total', summary.tasks.total], ['tasks', 'overdue', summary.tasks.overdue],
      ['tasks', 'completedInRange', summary.tasks.completedInRange], ['tasks', 'createdInRange', summary.tasks.createdInRange]);
    for (const [k, v] of Object.entries(summary.tasks.byStatus)) rows.push(['tasks.byStatus', k, v]);
    for (const [k, v] of Object.entries(summary.tasks.byPriority)) rows.push(['tasks.byPriority', k, v]);
    rows.push(['team', 'members', summary.team.members], ['team', 'unassignedTasks', summary.team.unassignedTasks]);
    for (const row of summary.team.tasksPerAssignee) {
      rows.push(['team.tasksPerAssignee', row.name ?? row.userId, `total=${row.total} done=${row.done} open=${row.open}`]);
    }
    rows.push(['security', 'totalFindings', summary.security.totalFindings]);
    for (const [k, v] of Object.entries(summary.security.openBySeverity)) rows.push(['security.openBySeverity', k, v]);
    rows.push(['ai', 'calls', summary.ai.calls], ['ai', 'tokens', summary.ai.tokens], ['ai', 'costUsd', summary.ai.costUsd]);
    for (const [k, v] of Object.entries(summary.revenue.paidByCurrency)) rows.push(['revenue.paidByCurrency', k, v]);
    for (const [k, v] of Object.entries(summary.revenue.outstandingByCurrency)) rows.push(['revenue.outstandingByCurrency', k, v]);
    rows.push(['revenue', 'paymentsInRange.count', summary.revenue.paymentsInRange.count]);
    for (const [k, v] of Object.entries(summary.revenue.paymentsInRange.byCurrency)) rows.push(['revenue.paymentsInRange.byCurrency', k, v]);
    for (const [stage, bucket] of Object.entries(summary.crm.pipeline.byStage)) {
      rows.push(['crm.pipeline', stage, bucket.count]);
      for (const [cur, amount] of Object.entries(bucket.amountByCurrency)) rows.push([`crm.pipeline.${stage}.amount`, cur, amount]);
    }
    rows.push(['crm', 'leads.total', summary.crm.leads.total],
      ['crm', 'leads.conversionRate', summary.crm.leads.conversionRate],
      ['crm', 'proposals.accepted', summary.crm.proposals.accepted],
      ['crm', 'followUps.overdue', summary.crm.followUps.overdue]);
    for (const [k, v] of Object.entries(summary.crm.proposals.acceptedTotalByCurrency)) {
      rows.push(['crm.proposals.acceptedTotalByCurrency', k, v]);
    }
    const content = ['section,metric,value', ...rows.map((r) => r.map(esc).join(','))].join('\n') + '\n';
    return {
      format: 'csv',
      filename: `devpilot-report-${workspaceId.slice(0, 8)}-${summary.generatedAt.slice(0, 10)}.csv`,
      content,
    };
  }
}
