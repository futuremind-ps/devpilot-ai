import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';

// Phase 6 worker A: CRM + client portal + billing + reports.
// Stripe is a local mock; webhook signatures are computed for real.
let stripe, app, base;
let lastCheckout = null;
const WEBHOOK_SECRET = 'whsec_phase6_test_secret';

before(async () => {
  stripe = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/v1/checkout/sessions' && req.method === 'POST') {
        lastCheckout = { headers: req.headers, form: new URLSearchParams(raw) };
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: 'cs_test_mock_1', url: 'https://checkout.stripe.test/cs_test_mock_1' }));
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((r) => stripe.listen(0, r));
  process.env.STRIPE_API_BASE_URL = `http://127.0.0.1:${stripe.address().port}`;
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  delete process.env.STRIPE_SECRET_KEY; // checkout must start unconfigured
  delete process.env.DATABASE_URL; // in-memory store for tests
  const { createApp } = await import('../dist/create-app.js');
  app = await createApp();
  await app.listen(0);
  base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
});
after(async () => { await app.close(); stripe.close(); });

async function req(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const uniq = () => Math.random().toString(36).slice(2, 10);
async function register(label) {
  const email = `${label}-${uniq()}@example.test`;
  const reg = await req('POST', '/auth/register', { body: { name: label, email, password: 'correct-horse-battery' } });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  const me = await req('GET', '/auth/me', { token: reg.json.token });
  return { token: reg.json.token, email, userId: me.json.user.id };
}
async function makeWorkspace(label) {
  const owner = await register(label);
  const ws = await req('POST', '/workspaces', { token: owner.token, body: { name: `${label} ws` } });
  assert.equal(ws.status, 201, JSON.stringify(ws.json));
  return { ...owner, workspaceId: ws.json.workspace.id };
}
async function addMember(owner, email, role) {
  const res = await req('POST', `/workspaces/${owner.workspaceId}/members`, {
    token: owner.token, body: { email, role },
  });
  assert.ok([200, 201].includes(res.status), JSON.stringify(res.json));
  return res;
}

test('CRM CRUD, proposal totals computed server-side, follow-ups, report', async () => {
  const { token, workspaceId } = await makeWorkspace('crm');

  const created = await req('POST', `/workspaces/${workspaceId}/crm/clients`, {
    token, body: { name: 'Acme Ltd', company: 'Acme', email: 'ops@acme.test', phone: '+970-555' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const clientId = created.json.client.id;
  assert.equal(created.json.client.status, 'active');

  const patched = await req('PATCH', `/crm/clients/${clientId}`, { token, body: { notes: 'VIP', status: 'active' } });
  assert.equal(patched.json.client.notes, 'VIP');
  const got = await req('GET', `/crm/clients/${clientId}`, { token });
  assert.equal(got.json.client.name, 'Acme Ltd');
  const list = await req('GET', `/workspaces/${workspaceId}/crm/clients`, { token });
  assert.equal(list.json.clients.length, 1);
  const badEmail = await req('POST', `/workspaces/${workspaceId}/crm/clients`, { token, body: { name: 'X', email: 'nope' } });
  assert.equal(badEmail.status, 400);

  const contact = await req('POST', `/crm/clients/${clientId}/contacts`, {
    token, body: { name: 'Sara', email: 'sara@acme.test', role: 'CTO' },
  });
  assert.equal(contact.status, 201, JSON.stringify(contact.json));
  const contacts = await req('GET', `/crm/clients/${clientId}/contacts`, { token });
  assert.equal(contacts.json.contacts.length, 1);
  const delContact = await req('DELETE', `/crm/contacts/${contact.json.contact.id}`, { token });
  assert.equal(delContact.json.deleted, true);

  const lead = await req('POST', `/workspaces/${workspaceId}/crm/leads`, {
    token, body: { name: 'Lead One', email: 'lead@example.test', source: 'referral', score: 80 },
  });
  assert.equal(lead.status, 201, JSON.stringify(lead.json));
  const leadPatched = await req('PATCH', `/crm/leads/${lead.json.lead.id}`, { token, body: { status: 'qualified', clientId } });
  assert.equal(leadPatched.json.lead.status, 'qualified');
  assert.equal((await req('GET', `/workspaces/${workspaceId}/crm/leads`, { token })).json.leads.length, 1);

  const opp = await req('POST', `/workspaces/${workspaceId}/crm/opportunities`, {
    token, body: { name: 'Website rebuild', clientId, leadId: lead.json.lead.id, stage: 'negotiation', amount: 5000, currency: 'USD', probability: 70 },
  });
  assert.equal(opp.status, 201, JSON.stringify(opp.json));
  const badCurrency = await req('POST', `/workspaces/${workspaceId}/crm/opportunities`, {
    token, body: { name: 'Bad', amount: 10, currency: 'US' },
  });
  assert.equal(badCurrency.status, 400);

  const past = new Date(Date.now() - 86_400_000).toISOString();
  const future = new Date(Date.now() + 86_400_000).toISOString();
  await req('POST', `/workspaces/${workspaceId}/crm/follow-ups`, {
    token, body: { entityType: 'lead', entityId: lead.json.lead.id, title: 'Call later', dueAt: future },
  });
  const overdueFu = await req('POST', `/workspaces/${workspaceId}/crm/follow-ups`, {
    token, body: { entityType: 'client', entityId: clientId, title: 'Overdue call', dueAt: past },
  });
  assert.equal(overdueFu.json.followUp.overdue, true);
  const followUps = await req('GET', `/workspaces/${workspaceId}/crm/follow-ups`, { token });
  assert.equal(followUps.json.followUps.length, 2);
  assert.equal(followUps.json.followUps[0].title, 'Overdue call', 'sorted by dueAt');
  const doneFu = await req('PATCH', `/crm/follow-ups/${overdueFu.json.followUp.id}`, { token, body: { done: true } });
  assert.ok(doneFu.json.followUp.doneAt);
  assert.equal(doneFu.json.followUp.overdue, false);
  await req('DELETE', `/crm/follow-ups/${doneFu.json.followUp.id}`, { token });

  const proposal = await req('POST', `/workspaces/${workspaceId}/crm/proposals`, {
    token,
    body: {
      title: 'Website rebuild proposal', clientId, opportunityId: opp.json.opportunity.id,
      items: [
        { description: 'Design', quantity: 2, unitPrice: 100 },
        { description: 'Hosting setup', quantity: 1, unitPrice: 50.5 },
      ],
      currency: 'USD', taxRate: 10, status: 'sent',
      // Client-supplied totals must be ignored:
      subtotal: 1, total: 1,
    },
  });
  assert.equal(proposal.status, 201, JSON.stringify(proposal.json));
  assert.equal(proposal.json.proposal.subtotal, 250.5);
  assert.equal(proposal.json.proposal.taxTotal, 25.05);
  assert.equal(proposal.json.proposal.total, 275.55);
  assert.ok(proposal.json.proposal.sentAt);

  const report = await req('GET', `/workspaces/${workspaceId}/crm/report`, { token });
  assert.equal(report.status, 200, JSON.stringify(report.json));
  assert.equal(report.json.pipeline.byStage.negotiation.count, 1);
  assert.equal(report.json.pipeline.openAmountByCurrency.USD, 5000);
  assert.equal(report.json.leads.byStatus.qualified, 1);
  assert.equal(report.json.followUps.overdue, 0);
  assert.equal(report.json.proposals.byStatus.sent, 1);

  // Deletes work and then 404.
  const temp = await req('POST', `/workspaces/${workspaceId}/crm/clients`, { token, body: { name: 'Temp' } });
  assert.equal((await req('DELETE', `/crm/clients/${temp.json.client.id}`, { token })).json.deleted, true);
  assert.equal((await req('GET', `/crm/clients/${temp.json.client.id}`, { token })).status, 404);
  assert.equal((await req('DELETE', `/crm/leads/${lead.json.lead.id}`, { token })).json.deleted, true);
  assert.equal((await req('DELETE', `/crm/opportunities/${opp.json.opportunity.id}`, { token })).json.deleted, true);
});

test('accepting a proposal creates a project + invoice; second accept is 409', async () => {
  const { token, workspaceId } = await makeWorkspace('accept');
  const client = await req('POST', `/workspaces/${workspaceId}/crm/clients`, { token, body: { name: 'Beta Co' } });
  const clientId = client.json.client.id;
  const opp = await req('POST', `/workspaces/${workspaceId}/crm/opportunities`, {
    token, body: { name: 'App build', clientId, stage: 'proposal', amount: 1000 },
  });
  const proposal = await req('POST', `/workspaces/${workspaceId}/crm/proposals`, {
    token,
    body: {
      title: 'App build', clientId, opportunityId: opp.json.opportunity.id, status: 'sent',
      items: [{ description: 'MVP', quantity: 1, unitPrice: 1000 }], taxRate: 0,
    },
  });
  const proposalId = proposal.json.proposal.id;

  const accepted = await req('POST', `/crm/proposals/${proposalId}/accept`, { token, body: {} });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
  assert.equal(accepted.json.proposal.status, 'accepted');
  assert.ok(accepted.json.proposal.acceptedAt);
  assert.equal(accepted.json.proposal.projectId, accepted.json.project.id);
  assert.equal(accepted.json.project.clientId, clientId);
  assert.equal(accepted.json.project.name, 'App build');
  assert.equal(accepted.json.invoice.status, 'sent');
  assert.equal(accepted.json.invoice.total, 1000);
  assert.equal(accepted.json.invoice.clientId, clientId);

  const again = await req('POST', `/crm/proposals/${proposalId}/accept`, { token, body: {} });
  assert.equal(again.status, 409);
  const projects = await req('GET', `/projects?workspaceId=${workspaceId}`, { token });
  assert.equal(projects.json.projects.length, 1, 'no duplicate project on re-accept');

  const opps = await req('GET', `/workspaces/${workspaceId}/crm/opportunities`, { token });
  assert.equal(opps.json.opportunities[0].stage, 'won');
  const notifications = await req('GET', `/notifications?workspaceId=${workspaceId}`, { token });
  assert.ok(notifications.json.notifications.some((n) => n.type === 'crm'), 'admins notified');
});

test('tenant isolation (outsider 404) and viewer read-only (403 on writes)', async () => {
  const owner = await makeWorkspace('iso');
  const outsider = await makeWorkspace('outsider');
  const client = await req('POST', `/workspaces/${owner.workspaceId}/crm/clients`, {
    token: owner.token, body: { name: 'Private Client' },
  });
  const clientId = client.json.client.id;

  assert.equal((await req('GET', `/workspaces/${owner.workspaceId}/crm/clients`, { token: outsider.token })).status, 404);
  assert.equal((await req('GET', `/crm/clients/${clientId}`, { token: outsider.token })).status, 404);
  assert.equal((await req('PATCH', `/crm/clients/${clientId}`, { token: outsider.token, body: { name: 'Hacked' } })).status, 404);
  assert.equal((await req('GET', `/workspaces/${owner.workspaceId}/billing/plans`, { token: outsider.token })).status, 404);
  assert.equal((await req('GET', `/workspaces/${owner.workspaceId}/reports/summary`, { token: outsider.token })).status, 404);

  const viewer = await register('viewer');
  await addMember(owner, viewer.email, 'viewer');
  assert.equal((await req('GET', `/workspaces/${owner.workspaceId}/crm/clients`, { token: viewer.token })).status, 200);
  assert.equal((await req('GET', `/workspaces/${owner.workspaceId}/billing/subscription`, { token: viewer.token })).status, 200);
  const write = await req('POST', `/workspaces/${owner.workspaceId}/crm/clients`, { token: viewer.token, body: { name: 'Nope' } });
  assert.equal(write.status, 403);
  const planWrite = await req('POST', `/workspaces/${owner.workspaceId}/billing/plans`, {
    token: viewer.token, body: { name: 'Nope', price: 1 },
  });
  assert.equal(planWrite.status, 403);
  const subscribe = await req('POST', `/workspaces/${owner.workspaceId}/billing/subscribe`, {
    token: viewer.token, body: { planId: 'whatever' },
  });
  assert.equal(subscribe.status, 403);
});

test('client portal: linked client sees only its own project/invoices, internal tasks hidden', async () => {
  const owner = await makeWorkspace('portal');
  const userA = await register('clienta');
  const userB = await register('clientb');
  await addMember(owner, userA.email, 'client');
  await addMember(owner, userB.email, 'client');
  const clientA = (await req('POST', `/workspaces/${owner.workspaceId}/crm/clients`, {
    token: owner.token, body: { name: 'Client A', userId: userA.userId },
  })).json.client;
  const clientB = (await req('POST', `/workspaces/${owner.workspaceId}/crm/clients`, {
    token: owner.token, body: { name: 'Client B', userId: userB.userId },
  })).json.client;

  const projectA = (await req('POST', '/projects', {
    token: owner.token, body: { workspaceId: owner.workspaceId, name: 'Project A', clientId: clientA.id },
  })).json.project;
  const projectB = (await req('POST', '/projects', {
    token: owner.token, body: { workspaceId: owner.workspaceId, name: 'Project B', clientId: clientB.id },
  })).json.project;
  await req('POST', '/tasks', {
    token: owner.token, body: { projectId: projectA.id, title: 'Visible milestone task', clientVisible: true, status: 'done' },
  });
  await req('POST', '/tasks', {
    token: owner.token, body: { projectId: projectA.id, title: 'SECRET internal task', clientVisible: false },
  });
  await req('POST', '/tasks', {
    token: owner.token, body: { projectId: projectB.id, title: 'B visible task', clientVisible: true },
  });
  const milestone = (await req('POST', `/projects/${projectA.id}/milestones`, {
    token: owner.token, body: { name: 'Launch' },
  })).json.milestone;
  const invoiceA = (await req('POST', `/workspaces/${owner.workspaceId}/billing/invoices`, {
    token: owner.token, body: { clientId: clientA.id, status: 'sent', items: [{ description: 'Work', quantity: 1, unitPrice: 100 }] },
  })).json.invoice;
  await req('POST', `/workspaces/${owner.workspaceId}/billing/invoices`, {
    token: owner.token, body: { clientId: clientB.id, status: 'sent', items: [{ description: 'B work', quantity: 1, unitPrice: 200 }] },
  });

  // Client A portal list: only A, hidden task absent everywhere in payload.
  const portal = await req('GET', `/workspaces/${owner.workspaceId}/portal/projects`, { token: userA.token });
  assert.equal(portal.status, 200, JSON.stringify(portal.json));
  assert.equal(portal.json.projects.length, 1);
  assert.equal(portal.json.projects[0].id, projectA.id);
  assert.equal(portal.json.projects[0].tasks.length, 1);
  assert.equal(portal.json.projects[0].tasks[0].title, 'Visible milestone task');
  assert.ok(!JSON.stringify(portal.json).includes('SECRET'), 'internal task must not leak');
  assert.ok(!JSON.stringify(portal.json).includes('Project B'), 'other client project must not leak');
  assert.equal(portal.json.projects[0].progress.totalTasks, 2);
  assert.equal(portal.json.projects[0].progress.doneTasks, 1);
  assert.equal(portal.json.projects[0].progress.percent, 50);
  assert.equal(portal.json.projects[0].milestones.length, 1);

  // Supplying another clientId as a client is ignored (still pinned to A).
  const spoof = await req('GET', `/workspaces/${owner.workspaceId}/portal/projects?clientId=${clientB.id}`, { token: userA.token });
  assert.equal(spoof.json.projects.length, 1);
  assert.equal(spoof.json.projects[0].id, projectA.id);

  assert.equal((await req('GET', `/portal/projects/${projectA.id}`, { token: userA.token })).status, 200);
  assert.equal((await req('GET', `/portal/projects/${projectB.id}`, { token: userA.token })).status, 404);

  const portalInvoices = await req('GET', `/workspaces/${owner.workspaceId}/portal/invoices`, { token: userA.token });
  assert.equal(portalInvoices.json.invoices.length, 1);
  assert.equal(portalInvoices.json.invoices[0].id, invoiceA.id);

  // Client role has no internal access at all.
  assert.equal((await req('GET', `/projects?workspaceId=${owner.workspaceId}`, { token: userA.token })).status, 403);
  assert.equal((await req('GET', `/workspaces/${owner.workspaceId}/crm/clients`, { token: userA.token })).status, 403);
  assert.equal((await req('GET', `/workspaces/${owner.workspaceId}/billing/invoices`, { token: userA.token })).status, 403);

  // Client request creates a client-visible task; cross-client request 404s.
  const request = await req('POST', `/portal/projects/${projectA.id}/requests`, {
    token: userA.token, body: { title: 'Please add export', body: 'CSV please' },
  });
  assert.equal(request.status, 201, JSON.stringify(request.json));
  assert.equal(request.json.task.clientVisible, true);
  assert.equal(request.json.task.status, 'todo');
  const ownerTasks = await req('GET', `/tasks?projectId=${projectA.id}`, { token: owner.token });
  assert.ok(ownerTasks.json.tasks.some((t) => t.title === 'Please add export'));
  assert.equal((await req('POST', `/portal/projects/${projectB.id}/requests`, {
    token: userA.token, body: { title: 'Sneaky' },
  })).status, 404);

  // Milestone approval is recorded once.
  const approve = await req('POST', `/portal/milestones/${milestone.id}/approve`, { token: userA.token });
  assert.ok([200, 201].includes(approve.status), JSON.stringify(approve.json));
  assert.ok(approve.json.milestone.clientApprovedAt);
  assert.equal(approve.json.milestone.clientApprovedById, userA.userId);
  const approveAgain = await req('POST', `/portal/milestones/${milestone.id}/approve`, { token: userA.token });
  assert.equal(approveAgain.json.milestone.clientApprovedAt, approve.json.milestone.clientApprovedAt);

  // Internal preview: owner with clientId sees A's portal view; without, all.
  const preview = await req('GET', `/workspaces/${owner.workspaceId}/portal/projects?clientId=${clientA.id}`, { token: owner.token });
  assert.equal(preview.json.projects.length, 1);
  const previewAll = await req('GET', `/workspaces/${owner.workspaceId}/portal/projects`, { token: owner.token });
  assert.equal(previewAll.json.projects.length, 2);

  // Unlinked client-role user gets an explicit 403.
  const unlinked = await register('unlinked');
  await addMember(owner, unlinked.email, 'client');
  const denied = await req('GET', `/workspaces/${owner.workspaceId}/portal/projects`, { token: unlinked.token });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error.code, 'portal_not_linked');
});

test('billing defaults, trial subscribe with coupon, change, cancel, 100% coupon', async () => {
  const { token, workspaceId } = await makeWorkspace('billing');

  const plans = await req('GET', `/workspaces/${workspaceId}/billing/plans`, { token });
  assert.equal(plans.status, 200, JSON.stringify(plans.json));
  assert.deepEqual(plans.json.plans.map((p) => p.slug), ['free', 'pro', 'business', 'enterprise']);
  const bySlug = Object.fromEntries(plans.json.plans.map((p) => [p.slug, p]));
  assert.equal(bySlug.free.price, 0);
  assert.equal(bySlug.free.limits.projects, 10);
  assert.equal(bySlug.pro.price, 19);
  assert.equal(bySlug.business.price, 49);
  assert.equal(bySlug.enterprise.limits.members, -1);

  const sub0 = await req('GET', `/workspaces/${workspaceId}/billing/subscription`, { token });
  assert.equal(sub0.json.subscription.status, 'active');
  assert.equal(sub0.json.plan.slug, 'free');
  assert.equal(sub0.json.usage.projects, 0);
  assert.equal(sub0.json.limits.members, 5);

  const coupon = await req('POST', `/workspaces/${workspaceId}/billing/coupons`, {
    token, body: { code: 'save20', percentOff: 20 },
  });
  assert.equal(coupon.status, 201, JSON.stringify(coupon.json));
  assert.equal(coupon.json.coupon.code, 'SAVE20', 'codes stored uppercase');
  const dupCoupon = await req('POST', `/workspaces/${workspaceId}/billing/coupons`, {
    token, body: { code: 'SAVE20', percentOff: 10 },
  });
  assert.equal(dupCoupon.status, 409);

  const badCoupon = await req('POST', `/workspaces/${workspaceId}/billing/subscribe`, {
    token, body: { planId: bySlug.pro.id, couponCode: 'NOPE' },
  });
  assert.equal(badCoupon.status, 400);

  const subscribed = await req('POST', `/workspaces/${workspaceId}/billing/subscribe`, {
    token, body: { planId: bySlug.pro.id, couponCode: 'save20' },
  });
  assert.equal(subscribed.status, 201, JSON.stringify(subscribed.json));
  assert.equal(subscribed.json.subscription.status, 'trialing');
  const trialDays = (new Date(subscribed.json.subscription.trialEndsAt) - Date.now()) / 86_400_000;
  assert.ok(trialDays > 13 && trialDays <= 14, `trial ~14 days, got ${trialDays}`);
  assert.equal(subscribed.json.invoice.status, 'sent');
  assert.equal(subscribed.json.invoice.subtotal, 19);
  assert.equal(subscribed.json.invoice.discount, 3.8);
  assert.equal(subscribed.json.invoice.total, 15.2);
  const coupons = await req('GET', `/workspaces/${workspaceId}/billing/coupons`, { token });
  assert.equal(coupons.json.coupons.find((c) => c.code === 'SAVE20').redeemedCount, 1);

  const changed = await req('POST', `/workspaces/${workspaceId}/billing/subscription/change`, {
    token, body: { planId: bySlug.business.id },
  });
  assert.equal(changed.json.plan.slug, 'business');
  assert.equal(changed.json.invoice.total, 49);

  const cancelled = await req('POST', `/workspaces/${workspaceId}/billing/subscription/cancel`, { token, body: {} });
  assert.equal(cancelled.json.subscription.cancelAtPeriodEnd, true);
  assert.equal(cancelled.json.subscription.status, 'trialing');

  // 100% coupon: active immediately, invoice paid at 0.
  await req('POST', `/workspaces/${workspaceId}/billing/coupons`, { token, body: { code: 'FREE100', percentOff: 100 } });
  const free100 = await req('POST', `/workspaces/${workspaceId}/billing/subscribe`, {
    token, body: { planId: bySlug.pro.id, couponCode: 'FREE100' },
  });
  assert.equal(free100.json.subscription.status, 'active');
  assert.equal(free100.json.invoice.status, 'paid');
  assert.equal(free100.json.invoice.total, 0);

  // Plan in use cannot be deleted; duplicate slug 409; unused plan deletes.
  assert.equal((await req('DELETE', `/billing/plans/${bySlug.pro.id}`, { token })).status, 409);
  const custom = await req('POST', `/workspaces/${workspaceId}/billing/plans`, {
    token, body: { name: 'Starter', slug: 'starter', price: 9, limits: { projects: 3 } },
  });
  assert.equal(custom.status, 201, JSON.stringify(custom.json));
  assert.equal(custom.json.plan.limits.projects, 3);
  assert.equal((await req('POST', `/workspaces/${workspaceId}/billing/plans`, {
    token, body: { name: 'Starter 2', slug: 'starter', price: 9 },
  })).status, 409);
  const patchedPlan = await req('PATCH', `/billing/plans/${custom.json.plan.id}`, { token, body: { price: 12 } });
  assert.equal(patchedPlan.json.plan.price, 12);
  assert.equal((await req('DELETE', `/billing/plans/${custom.json.plan.id}`, { token })).json.deleted, true);
  assert.equal((await req('DELETE', `/billing/coupons/${coupon.json.coupon.id}`, { token })).json.deleted, true);

  // Back to free: active, no invoice.
  const backToFree = await req('POST', `/workspaces/${workspaceId}/billing/subscribe`, {
    token, body: { planId: bySlug.free.id },
  });
  assert.equal(backToFree.json.subscription.status, 'active');
  assert.equal(backToFree.json.invoice, null);
});

test('invoice lifecycle and manual payments: partial -> paid, overpay rejected', async () => {
  const { token, workspaceId } = await makeWorkspace('invoices');
  const created = await req('POST', `/workspaces/${workspaceId}/billing/invoices`, {
    token, body: { items: [{ description: 'Consulting', quantity: 1, unitPrice: 100 }], taxRate: 10 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const invoice = created.json.invoice;
  assert.equal(invoice.status, 'draft');
  assert.equal(invoice.total, 110);
  assert.match(invoice.number, /^INV-\d{4}-\d{4}$/);

  const payDraft = await req('POST', `/billing/invoices/${invoice.id}/payments`, { token, body: { amount: 10, method: 'bank' } });
  assert.equal(payDraft.status, 409);

  const sent = await req('PATCH', `/billing/invoices/${invoice.id}`, { token, body: { status: 'sent' } });
  assert.equal(sent.json.invoice.status, 'sent');
  assert.ok(sent.json.invoice.issuedAt);

  const partial = await req('POST', `/billing/invoices/${invoice.id}/payments`, {
    token, body: { amount: 40, method: 'bank_transfer', reference: 'TXN-1' },
  });
  assert.equal(partial.status, 201, JSON.stringify(partial.json));
  assert.equal(partial.json.invoice.status, 'partially_paid');
  assert.equal(partial.json.invoice.amountPaid, 40);
  assert.equal(partial.json.payment.status, 'recorded');

  const overpay = await req('POST', `/billing/invoices/${invoice.id}/payments`, { token, body: { amount: 100, method: 'cash' } });
  assert.equal(overpay.status, 400);
  assert.equal(overpay.json.error.code, 'overpayment');

  const settled = await req('POST', `/billing/invoices/${invoice.id}/payments`, { token, body: { amount: 70, method: 'cash' } });
  assert.equal(settled.json.invoice.status, 'paid');
  assert.equal(settled.json.invoice.amountPaid, 110);
  assert.ok(settled.json.invoice.paidAt);

  assert.equal((await req('PATCH', `/billing/invoices/${invoice.id}`, { token, body: { notes: 'edit' } })).status, 409,
    'paid invoice cannot be edited');
  const got = await req('GET', `/billing/invoices/${invoice.id}`, { token });
  assert.equal(got.json.payments.length, 2);
  const payments = await req('GET', `/workspaces/${workspaceId}/billing/payments`, { token });
  assert.equal(payments.json.payments.length, 2);
  const invoices = await req('GET', `/workspaces/${workspaceId}/billing/invoices`, { token });
  assert.equal(invoices.json.invoices.length, 1);

  // Void flow.
  const second = await req('POST', `/workspaces/${workspaceId}/billing/invoices`, {
    token, body: { status: 'sent', items: [{ description: 'X', quantity: 1, unitPrice: 10 }] },
  });
  const voided = await req('PATCH', `/billing/invoices/${second.json.invoice.id}`, { token, body: { status: 'void' } });
  assert.equal(voided.json.invoice.status, 'void');
  assert.equal((await req('POST', `/billing/invoices/${second.json.invoice.id}/payments`, {
    token, body: { amount: 10, method: 'cash' },
  })).status, 409);
});

test('plan entitlement: projects limit 1 blocks the second project with 402', async () => {
  const { token, workspaceId } = await makeWorkspace('limits');
  const plan = await req('POST', `/workspaces/${workspaceId}/billing/plans`, {
    token,
    body: {
      name: 'Tiny', slug: 'tiny', price: 5, tier: 'pro',
      limits: { members: 5, projects: 1, repositories: 1, aiTokensPerMonth: 1000, monitors: 1 },
    },
  });
  assert.equal(plan.status, 201, JSON.stringify(plan.json));
  const subscribed = await req('POST', `/workspaces/${workspaceId}/billing/subscribe`, {
    token, body: { planId: plan.json.plan.id },
  });
  assert.equal(subscribed.json.subscription.status, 'trialing');

  const first = await req('POST', '/projects', { token, body: { workspaceId, name: 'Only project' } });
  assert.equal(first.status, 201, JSON.stringify(first.json));
  const second = await req('POST', '/projects', { token, body: { workspaceId, name: 'One too many' } });
  assert.equal(second.status, 402, JSON.stringify(second.json));
  assert.equal(second.json.error.code, 'plan_limit_exceeded');
  assert.match(second.json.error.message, /projects/);
});

test('Stripe checkout: 503 without key, hosted session via mock with key', async () => {
  const { token, workspaceId } = await makeWorkspace('checkout');
  const plans = await req('GET', `/workspaces/${workspaceId}/billing/plans`, { token });
  const pro = plans.json.plans.find((p) => p.slug === 'pro');

  delete process.env.STRIPE_SECRET_KEY;
  const unconfigured = await req('POST', `/workspaces/${workspaceId}/billing/checkout`, {
    token, body: { planId: pro.id },
  });
  assert.equal(unconfigured.status, 503, JSON.stringify(unconfigured.json));
  assert.equal(unconfigured.json.error.code, 'payment_not_configured');

  process.env.STRIPE_SECRET_KEY = 'sk_test_phase6_mock';
  try {
    const checkout = await req('POST', `/workspaces/${workspaceId}/billing/checkout`, {
      token, body: { planId: pro.id },
    });
    assert.equal(checkout.status, 201, JSON.stringify(checkout.json));
    assert.equal(checkout.json.url, 'https://checkout.stripe.test/cs_test_mock_1');
    assert.equal(checkout.json.sessionId, 'cs_test_mock_1');
    assert.equal(lastCheckout.headers.authorization, 'Bearer sk_test_phase6_mock');
    assert.equal(lastCheckout.form.get('mode'), 'payment');
    assert.equal(lastCheckout.form.get('line_items[0][price_data][unit_amount]'), '1900');
    assert.equal(lastCheckout.form.get('line_items[0][price_data][currency]'), 'usd');
    assert.equal(lastCheckout.form.get('metadata[workspaceId]'), workspaceId);
    assert.equal(lastCheckout.form.get('metadata[planId]'), pro.id);
  } finally {
    delete process.env.STRIPE_SECRET_KEY;
  }
});

function stripeEvent(workspaceId, planId, sessionId, extraMetadata = {}) {
  return JSON.stringify({
    id: `evt_${sessionId}`, type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId, amount_total: 1900, currency: 'usd', customer: 'cus_phase6',
        metadata: { workspaceId, planId, ...extraMetadata },
      },
    },
  });
}
async function postWebhook(rawBody, secret = WEBHOOK_SECRET) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  const res = await fetch(`${base}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${v1}` },
    body: rawBody,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

test('Stripe webhook: valid signature activates, duplicate idempotent, bad signature 400', async () => {
  const { token, workspaceId } = await makeWorkspace('webhook');
  const plans = await req('GET', `/workspaces/${workspaceId}/billing/plans`, { token });
  const pro = plans.json.plans.find((p) => p.slug === 'pro');
  const invoice = (await req('POST', `/workspaces/${workspaceId}/billing/invoices`, {
    token, body: { status: 'sent', items: [{ description: 'Pro plan', quantity: 1, unitPrice: 19 }] },
  })).json.invoice;

  const raw = stripeEvent(workspaceId, pro.id, 'cs_test_webhook_1', { invoiceId: invoice.id });
  const bad = await postWebhook(raw, 'whsec_wrong_secret');
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'invalid_signature');
  const beforeSub = await req('GET', `/workspaces/${workspaceId}/billing/subscription`, { token });
  assert.equal(beforeSub.json.plan.slug, 'free', 'bad signature must not activate anything');

  const ok = await postWebhook(raw);
  assert.ok([200, 201].includes(ok.status), JSON.stringify(ok.json));
  assert.equal(ok.json.received, true);
  const sub = await req('GET', `/workspaces/${workspaceId}/billing/subscription`, { token });
  assert.equal(sub.json.plan.slug, 'pro');
  assert.equal(sub.json.subscription.status, 'active');
  assert.equal(sub.json.subscription.provider, 'stripe');
  assert.equal(sub.json.subscription.providerCustomerId, 'cus_phase6');
  const paidInvoice = await req('GET', `/billing/invoices/${invoice.id}`, { token });
  assert.equal(paidInvoice.json.invoice.status, 'paid');
  let payments = await req('GET', `/workspaces/${workspaceId}/billing/payments`, { token });
  assert.equal(payments.json.payments.length, 1);
  assert.equal(payments.json.payments[0].reference, 'cs_test_webhook_1');
  assert.equal(payments.json.payments[0].amount, 19);
  assert.equal(payments.json.payments[0].status, 'succeeded');

  const duplicate = await postWebhook(raw);
  assert.ok([200, 201].includes(duplicate.status));
  assert.equal(duplicate.json.duplicate, true);
  payments = await req('GET', `/workspaces/${workspaceId}/billing/payments`, { token });
  assert.equal(payments.json.payments.length, 1, 'duplicate webhook must not double-record');

  const ignored = await postWebhook(JSON.stringify({ type: 'invoice.created', data: { object: {} } }));
  assert.ok([200, 201].includes(ignored.status));
  assert.equal(ignored.json.ignored, true);
});

test('reports summary aggregates real data; CSV export has sections', async () => {
  const { token, workspaceId } = await makeWorkspace('reports');
  const project = (await req('POST', '/projects', { token, body: { workspaceId, name: 'Report project' } })).json.project;
  const task = (await req('POST', '/tasks', { token, body: { projectId: project.id, title: 'Done task' } })).json.task;
  await req('PATCH', `/tasks/${task.id}`, { token, body: { status: 'done' } });
  await req('POST', '/tasks', {
    token, body: { projectId: project.id, title: 'Overdue task', dueDate: new Date(Date.now() - 86_400_000).toISOString() },
  });
  await req('POST', `/workspaces/${workspaceId}/crm/opportunities`, {
    token, body: { name: 'Deal', stage: 'negotiation', amount: 3000, currency: 'USD' },
  });
  const invoice = (await req('POST', `/workspaces/${workspaceId}/billing/invoices`, {
    token, body: { status: 'sent', items: [{ description: 'Work', quantity: 1, unitPrice: 200 }] },
  })).json.invoice;
  await req('POST', `/billing/invoices/${invoice.id}/payments`, { token, body: { amount: 200, method: 'bank' } });

  const summary = await req('GET', `/workspaces/${workspaceId}/reports/summary`, { token });
  assert.equal(summary.status, 200, JSON.stringify(summary.json));
  assert.equal(summary.json.projects.total, 1);
  assert.equal(summary.json.projects.byStatus.active, 1);
  assert.equal(summary.json.tasks.total, 2);
  assert.equal(summary.json.tasks.byStatus.done, 1);
  assert.equal(summary.json.tasks.overdue, 1);
  assert.equal(summary.json.tasks.completedInRange, 1);
  assert.equal(summary.json.team.members, 1);
  assert.equal(summary.json.security.openBySeverity.critical, 0);
  assert.equal(summary.json.ai.tokens, 0);
  assert.equal(summary.json.revenue.paidByCurrency.USD, 200);
  assert.equal(summary.json.revenue.paymentsInRange.count, 1);
  assert.equal(summary.json.crm.pipeline.openAmountByCurrency.USD, 3000);

  const ranged = await req('GET', `/workspaces/${workspaceId}/reports/summary?from=2999-01-01&to=2999-12-31`, { token });
  assert.equal(ranged.json.tasks.createdInRange, 0);
  assert.equal(ranged.json.revenue.paymentsInRange.count, 0);

  const csv = await req('GET', `/workspaces/${workspaceId}/reports/export?format=csv`, { token });
  assert.equal(csv.status, 200, JSON.stringify(csv.json));
  assert.equal(csv.json.format, 'csv');
  assert.match(csv.json.filename, /\.csv$/);
  assert.ok(csv.json.content.startsWith('section,metric,value'));
  assert.ok(csv.json.content.includes('revenue.paidByCurrency,USD,200'));
  assert.ok(csv.json.content.includes('crm.pipeline,negotiation,1'));

  const json = await req('GET', `/workspaces/${workspaceId}/reports/export`, { token });
  assert.equal(json.json.projects.total, 1);
});
