'use client';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ApiError, api } from '../../../lib/api';
import { useLocale } from '../../../lib/i18n';
import { useFormatDate } from './shared';

const enc = encodeURIComponent;

/* Local mirrors of the Phase 6 billing shapes in packages/shared. */
interface LineItem { description: string; quantity: number; unitPrice: number }
interface PlanLimits { members: number; projects: number; repositories: number; aiTokensPerMonth: number; monitors: number }
interface Plan {
  id: string; slug: string; name: string;
  tier: 'free' | 'pro' | 'business' | 'enterprise';
  interval: 'monthly' | 'yearly'; price: number; currency: string;
  limits: PlanLimits; features: string[]; isActive: boolean;
}
interface Subscription {
  id: string; planId: string;
  status: 'trialing' | 'active' | 'past_due' | 'cancelled' | 'expired';
  currentPeriodEnd: string | null; cancelAtPeriodEnd: boolean; couponCode: string | null;
}
interface Coupon {
  id: string; code: string; percentOff: number | null; amountOff: number | null;
  currency: string; redeemedCount: number; isActive: boolean;
}
type InvoiceStatus = 'draft' | 'sent' | 'paid' | 'overdue' | 'void' | 'partially_paid';
interface Invoice {
  id: string; clientId: string | null; number: string; status: InvoiceStatus;
  currency: string; items: LineItem[]; subtotal: number; taxTotal: number;
  total: number; amountPaid: number; dueDate: string | null;
}
interface Payment {
  id: string; invoiceId: string | null; amount: number; currency: string;
  method: string; status: string; reference: string | null; paidAt: string;
}
interface CrmClientLite { id: string; name: string }

const LIMIT_KEYS: Array<keyof PlanLimits> = ['members', 'projects', 'repositories', 'aiTokensPerMonth', 'monitors'];
const TIERS = ['free', 'pro', 'business', 'enterprise'] as const;
const INVOICE_STATUSES: InvoiceStatus[] = ['draft', 'sent', 'paid', 'overdue', 'void', 'partially_paid'];

function pick<T>(payload: unknown, keys: string[]): T[] {
  const root = (payload ?? {}) as Record<string, unknown>;
  for (const k of keys) if (Array.isArray(root[k])) return root[k] as T[];
  return Array.isArray(payload) ? (payload as T[]) : [];
}

interface Props { workspaceId: string; canManage: boolean }

/**
 * Phase 6 billing: plan cards, current subscription with usage bars,
 * subscribe/change/cancel, coupons, invoices with manual payment recording,
 * and provider checkout that reports `payment_not_configured` honestly
 * instead of faking success. Only owner/admin manage (canManage); member and
 * viewer are read-only. Mount with key={workspaceId}.
 */
export default function BillingSection({ workspaceId, canManage }: Props) {
  const t = useTranslations();
  const { locale } = useLocale();
  const fmtDate = useFormatDate();
  const [plans, setPlans] = useState<Plan[]>([]);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [currentPlan, setCurrentPlan] = useState<Plan | null>(null);
  const [usage, setUsage] = useState<Partial<PlanLimits>>({});
  const [limits, setLimits] = useState<Partial<PlanLimits>>({});
  const [coupons, setCoupons] = useState<Coupon[]>([]);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [clients, setClients] = useState<CrmClientLite[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [couponCode, setCouponCode] = useState('');
  const [cancelImmediate, setCancelImmediate] = useState(false);
  const [planForm, setPlanForm] = useState({
    name: '', slug: '', tier: 'pro' as Plan['tier'], interval: 'monthly' as Plan['interval'],
    price: '', currency: 'USD', features: '',
    members: '5', projects: '10', repositories: '10', aiTokensPerMonth: '100000', monitors: '5',
  });
  const [couponForm, setCouponForm] = useState({ code: '', percentOff: '', amountOff: '' });
  const [invoiceForm, setInvoiceForm] = useState({ clientId: '', currency: 'USD', taxRate: '0', dueDate: '' });
  const [items, setItems] = useState<LineItem[]>([{ description: '', quantity: 1, unitPrice: 0 }]);
  const [selectedInvoiceId, setSelectedInvoiceId] = useState('');
  const [paymentForm, setPaymentForm] = useState({ amount: '', method: 'manual', reference: '', note: '' });

  const money = useCallback((n: number | null | undefined, currency = 'USD') => {
    if (n === null || n === undefined) return '—';
    try {
      return new Intl.NumberFormat(locale === 'ar' ? 'ar' : 'en', { style: 'currency', currency }).format(n);
    } catch { return `${n} ${currency}`; }
  }, [locale]);
  const fmtNum = useCallback(
    (n: number) => new Intl.NumberFormat(locale === 'ar' ? 'ar' : 'en').format(n), [locale]);

  const fail = useCallback((e: unknown) => {
    setError(e instanceof Error ? e.message : t('common.requestFailed'));
  }, [t]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    const base = `/workspaces/${enc(workspaceId)}/billing`;
    const [pl, sub, cp, inv, pay, cl] = await Promise.allSettled([
      api<unknown>(`${base}/plans`),
      api<{ subscription: Subscription | null; plan: Plan | null; usage?: Partial<PlanLimits>; limits?: Partial<PlanLimits> }>(`${base}/subscription`),
      api<unknown>(`${base}/coupons`),
      api<unknown>(`${base}/invoices`),
      api<unknown>(`${base}/payments`),
      api<unknown>(`/workspaces/${enc(workspaceId)}/crm/clients`),
    ]);
    if (pl.status === 'fulfilled') setPlans(pick<Plan>(pl.value, ['plans']));
    if (sub.status === 'fulfilled') {
      setSubscription(sub.value.subscription ?? null);
      setCurrentPlan(sub.value.plan ?? null);
      setUsage(sub.value.usage ?? {});
      setLimits(sub.value.limits ?? sub.value.plan?.limits ?? {});
    }
    if (cp.status === 'fulfilled') setCoupons(pick<Coupon>(cp.value, ['coupons']));
    if (inv.status === 'fulfilled') setInvoices(pick<Invoice>(inv.value, ['invoices']));
    if (pay.status === 'fulfilled') setPayments(pick<Payment>(pay.value, ['payments']));
    if (cl.status === 'fulfilled') setClients(pick<CrmClientLite>(cl.value, ['clients']));
    const rejected = [pl, sub, cp, inv, pay].find((x) => x.status === 'rejected');
    if (rejected?.status === 'rejected') fail(rejected.reason);
    setLoading(false);
  }, [workspaceId, fail]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  async function act(fn: () => Promise<void>, ok?: string) {
    setError(''); setNotice(''); setBusy(true);
    try { await fn(); if (ok) setNotice(ok); } catch (e) { fail(e); } finally { setBusy(false); }
  }

  async function checkout(plan: Plan) {
    setError(''); setNotice(''); setBusy(true);
    try {
      const r = await api<{ url?: string }>(
        `/workspaces/${enc(workspaceId)}/billing/checkout`,
        { method: 'POST', body: { planId: plan.id } });
      if (r.url) {
        setNotice(t('billing.checkoutRedirect'));
        window.location.assign(r.url);
      } else {
        setNotice(t('billing.checkoutNotConfigured'));
      }
    } catch (e) {
      // Honest not-configured state: never present this as a success.
      if (e instanceof ApiError && (e.status === 503 || e.code === 'payment_not_configured')) {
        setNotice(t('billing.checkoutNotConfigured'));
      } else fail(e);
    } finally { setBusy(false); }
  }

  const subtotal = items.reduce((s, i) => s + (Number(i.quantity) || 0) * (Number(i.unitPrice) || 0), 0);
  const tax = subtotal * ((Number(invoiceForm.taxRate) || 0) / 100);
  const selectedInvoice = invoices.find((i) => i.id === selectedInvoiceId) ?? null;

  return (
    <section className="panel">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>{t('billing.title')}</h2>
        <button className="btn secondary small" onClick={() => { setError(''); void loadAll(); }}>
          {t('common.refresh')}
        </button>
      </div>
      <p className="muted">{t('billing.subtitle')}</p>
      {!canManage && <p className="muted">{t('billing.readOnly')}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {loading && <p className="muted">{t('common.loading')}</p>}

      <h3>{t('billing.currentPlan')}</h3>
      {subscription ? (
        <>
          <p>
            <strong>{currentPlan?.name ?? subscription.planId}</strong>{' '}
            <span className="badge">{t(`billing.subscriptionStatus.${subscription.status}`)}</span>
            {subscription.currentPeriodEnd && (
              <span className="muted"> · {t('billing.periodEnd')} {fmtDate(subscription.currentPeriodEnd)}</span>
            )}
            {subscription.cancelAtPeriodEnd && (
              <span className="badge" style={{ marginInlineStart: 8 }}>{t('billing.cancelAtPeriodEnd')}</span>
            )}
            {subscription.couponCode && <span className="muted"> · {subscription.couponCode}</span>}
          </p>
          <h4>{t('billing.usage')}</h4>
          <div className="grid" style={{ marginTop: 0 }}>
            {LIMIT_KEYS.map((k) => {
              const used = usage[k] ?? 0;
              const limit = limits[k];
              const percent = limit && limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
              return (
                <div className="card" key={k}>
                  <h3>{t(`billing.limits.${k}`)}</h3>
                  <div className="progress" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
                    <div style={{ width: `${percent}%` }} />
                  </div>
                  <p style={{ marginTop: 8 }}>
                    {limit !== undefined
                      ? t('billing.ofLimit', { used: fmtNum(used), limit: fmtNum(limit) })
                      : fmtNum(used)}
                  </p>
                </div>
              );
            })}
          </div>
          {canManage && subscription.status !== 'cancelled' && (
            <div className="row" style={{ marginTop: 12 }}>
              <label className="check-row" style={{ margin: 0 }}>
                <input type="checkbox" checked={cancelImmediate}
                  onChange={(e) => setCancelImmediate(e.target.checked)} />
                {t('billing.cancelImmediate')}
              </label>
              <button className="btn secondary small" disabled={busy} onClick={() => act(async () => {
                await api(`/workspaces/${enc(workspaceId)}/billing/subscription/cancel`,
                  { method: 'POST', body: { immediate: cancelImmediate } });
                await loadAll();
              }, t('billing.cancelled'))}>{t('billing.cancelSubscription')}</button>
            </div>
          )}
        </>
      ) : (
        !loading && <p className="muted">{t('billing.noSubscription')}</p>
      )}

      <h3>{t('billing.plans')}</h3>
      {canManage && (
        <div className="row">
          <input aria-label={t('billing.couponCode')} placeholder={t('billing.couponCode')}
            style={{ maxWidth: 260 }} value={couponCode} onChange={(e) => setCouponCode(e.target.value)} />
        </div>
      )}
      <div className="grid" style={{ marginTop: 12 }}>
        {plans.map((plan) => {
          const isCurrent = subscription?.planId === plan.id && subscription.status !== 'cancelled';
          return (
            <div className="card" key={plan.id}>
              <h3>{plan.name} <span className="badge">{t(`billing.tier.${plan.tier}`)}</span>
                {isCurrent && <span className="badge" style={{ marginInlineStart: 6 }}>{t('billing.current')}</span>}</h3>
              <p><strong>{money(plan.price, plan.currency)}</strong> / {t(`billing.interval.${plan.interval}`)} <span className="badge">{plan.isActive ? t('billing.planActive') : t('billing.planInactive')}</span></p>
              <ul className="clean">
                {LIMIT_KEYS.map((k) => (
                  <li key={k}><span>{t(`billing.limits.${k}`)}</span><span>{fmtNum(plan.limits?.[k] ?? 0)}</span></li>
                ))}
                {(plan.features ?? []).map((f) => <li key={f}><span>{f}</span></li>)}
              </ul>
              {canManage && (
                <div className="row" style={{ marginTop: 12 }}>
                  {!subscription || subscription.status === 'cancelled' ? (
                    <button className="btn small" disabled={busy} onClick={() => act(async () => {
                      const body: Record<string, unknown> = { planId: plan.id };
                      if (couponCode.trim()) body.couponCode = couponCode.trim();
                      await api(`/workspaces/${enc(workspaceId)}/billing/subscribe`, { method: 'POST', body });
                      await loadAll();
                    }, t('billing.subscribed'))}>{t('billing.subscribe')}</button>
                  ) : (
                    <button className="btn small" disabled={busy || isCurrent} onClick={() => act(async () => {
                      await api(`/workspaces/${enc(workspaceId)}/billing/subscription/change`,
                        { method: 'POST', body: { planId: plan.id } });
                      await loadAll();
                    }, t('billing.subscribed'))}>{t('billing.changePlan')}</button>
                  )}
                  <button className="btn secondary small" disabled={busy} onClick={() => act(async () => {
                    await api(`/billing/plans/${enc(plan.id)}`,
                      { method: 'PATCH', body: { isActive: !plan.isActive } });
                    await loadAll();
                  })}>{plan.isActive ? t('billing.deactivatePlan') : t('billing.activatePlan')}</button>
                  <button className="btn secondary small" disabled={busy} onClick={() => void checkout(plan)}>
                    {t('billing.checkout')}
                  </button>
                  <button className="btn secondary small" disabled={busy} onClick={() => {
                    if (!window.confirm(t('common.confirmDelete'))) return;
                    void act(async () => {
                      await api(`/billing/plans/${enc(plan.id)}`, { method: 'DELETE' }); await loadAll();
                    });
                  }}>{t('common.delete')}</button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {plans.length === 0 && !loading && <p className="muted">{t('billing.noPlans')}</p>}

      {canManage && (
        <>
          <h3>{t('billing.createPlan')}</h3>
          <div className="form-grid">
            <div><label htmlFor="billing-plan-name">{t('billing.planName')}</label>
              <input id="billing-plan-name" value={planForm.name} onChange={(e) => setPlanForm({ ...planForm, name: e.target.value })} /></div>
            <div><label htmlFor="billing-plan-slug">{t('billing.slug')}</label>
              <input id="billing-plan-slug" value={planForm.slug} onChange={(e) => setPlanForm({ ...planForm, slug: e.target.value })} /></div>
            <div><label htmlFor="billing-plan-tier">{t('billing.tierLabel')}</label>
              <select id="billing-plan-tier" value={planForm.tier} onChange={(e) => setPlanForm({ ...planForm, tier: e.target.value as Plan['tier'] })}>
                {TIERS.map((x) => <option key={x} value={x}>{t(`billing.tier.${x}`)}</option>)}
              </select></div>
            <div><label htmlFor="billing-plan-interval">{t('billing.intervalLabel')}</label>
              <select id="billing-plan-interval" value={planForm.interval} onChange={(e) => setPlanForm({ ...planForm, interval: e.target.value as Plan['interval'] })}>
                <option value="monthly">{t('billing.interval.monthly')}</option>
                <option value="yearly">{t('billing.interval.yearly')}</option>
              </select></div>
            <div><label htmlFor="billing-plan-price">{t('billing.price')}</label>
              <input id="billing-plan-price" type="number" min="0" step="any" value={planForm.price}
                onChange={(e) => setPlanForm({ ...planForm, price: e.target.value })} /></div>
            <div><label htmlFor="billing-plan-currency">{t('billing.currency')}</label>
              <input id="billing-plan-currency" value={planForm.currency} onChange={(e) => setPlanForm({ ...planForm, currency: e.target.value })} /></div>
            <div><label htmlFor="billing-plan-features">{t('billing.features')}</label>
              <input id="billing-plan-features" value={planForm.features} onChange={(e) => setPlanForm({ ...planForm, features: e.target.value })} /></div>
          </div>
          <h4>{t('billing.planLimits')}</h4>
          <div className="form-grid">
            {LIMIT_KEYS.map((k) => (
              <div key={k}><label htmlFor={`billing-plan-limit-${k}`}>{t(`billing.limits.${k}`)}</label>
                <input id={`billing-plan-limit-${k}`} type="number" min="0" value={planForm[k]}
                  onChange={(e) => setPlanForm({ ...planForm, [k]: e.target.value })} /></div>
            ))}
          </div>
          <button className="btn small" disabled={busy || !planForm.name.trim()} onClick={() => act(async () => {
            await api(`/workspaces/${enc(workspaceId)}/billing/plans`, {
              method: 'POST',
              body: {
                name: planForm.name.trim(),
                slug: planForm.slug.trim() || planForm.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-'),
                tier: planForm.tier, interval: planForm.interval,
                price: Number(planForm.price) || 0, currency: planForm.currency.trim() || 'USD',
                features: planForm.features.split(',').map((f) => f.trim()).filter(Boolean),
                limits: Object.fromEntries(LIMIT_KEYS.map((k) => [k, Number(planForm[k]) || 0])),
              },
            });
            await loadAll();
          }, t('billing.planCreated'))}>{t('billing.createPlan')}</button>
        </>
      )}

      <h3>{t('billing.coupons')}</h3>
      {canManage && (
        <div className="row">
          <input aria-label={t('billing.code')} placeholder={t('billing.code')} value={couponForm.code}
            onChange={(e) => setCouponForm({ ...couponForm, code: e.target.value })} />
          <input aria-label={t('billing.percentOff')} placeholder={t('billing.percentOff')} type="number" min="0" max="100"
            style={{ width: 160 }} value={couponForm.percentOff}
            onChange={(e) => setCouponForm({ ...couponForm, percentOff: e.target.value })} />
          <input aria-label={t('billing.amountOff')} placeholder={t('billing.amountOff')} type="number" min="0" step="any"
            style={{ width: 160 }} value={couponForm.amountOff}
            onChange={(e) => setCouponForm({ ...couponForm, amountOff: e.target.value })} />
          <button className="btn small" disabled={busy || !couponForm.code.trim()} onClick={() => act(async () => {
            const body: Record<string, unknown> = { code: couponForm.code.trim() };
            if (couponForm.percentOff) body.percentOff = Number(couponForm.percentOff);
            if (couponForm.amountOff) body.amountOff = Number(couponForm.amountOff);
            await api(`/workspaces/${enc(workspaceId)}/billing/coupons`, { method: 'POST', body });
            setCouponForm({ code: '', percentOff: '', amountOff: '' });
            await loadAll();
          }, t('billing.couponCreated'))}>{t('billing.addCoupon')}</button>
        </div>
      )}
      <ul className="clean">
        {coupons.map((c) => (
          <li key={c.id}>
            <span><code>{c.code}</code>
              <span className="muted">
                {c.percentOff !== null && <> · {c.percentOff}%</>}
                {c.amountOff !== null && <> · {money(c.amountOff, c.currency)}</>}
                {' · '}{t('billing.redeemed', { count: c.redeemedCount })}
              </span>
            </span>
            {canManage && (
              <button className="btn secondary small" disabled={busy} onClick={() => act(async () => {
                await api(`/billing/coupons/${enc(c.id)}`, { method: 'DELETE' }); await loadAll();
              })}>{t('common.delete')}</button>
            )}
          </li>
        ))}
        {coupons.length === 0 && !loading && <li className="muted">{t('billing.noCoupons')}</li>}
      </ul>

      <h3>{t('billing.invoices')}</h3>
      {canManage && (
        <>
          <div className="row">
            <select aria-label={t('billing.client')} style={{ width: 'auto' }} value={invoiceForm.clientId}
              onChange={(e) => setInvoiceForm({ ...invoiceForm, clientId: e.target.value })}>
              <option value="">{t('billing.client')}</option>
              {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <input aria-label={t('billing.currency')} style={{ width: 80 }} value={invoiceForm.currency}
              onChange={(e) => setInvoiceForm({ ...invoiceForm, currency: e.target.value })} />
            <input aria-label={t('billing.taxRate')} placeholder={t('billing.taxRate')} type="number" min="0" step="any"
              style={{ width: 140 }} value={invoiceForm.taxRate}
              onChange={(e) => setInvoiceForm({ ...invoiceForm, taxRate: e.target.value })} />
            <input aria-label={t('billing.dueDate')} type="date" style={{ width: 'auto' }} value={invoiceForm.dueDate}
              onChange={(e) => setInvoiceForm({ ...invoiceForm, dueDate: e.target.value })} />
          </div>
          <h4>{t('billing.items')}</h4>
          {items.map((item, i) => (
            <div className="row" key={i} style={{ marginBottom: 8 }}>
              <input aria-label={t('billing.description')} placeholder={t('billing.description')} value={item.description}
                onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))} />
              <input aria-label={t('billing.quantity')} type="number" min="0" step="any" style={{ width: 90 }}
                value={item.quantity}
                onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, quantity: Number(e.target.value) } : x)))} />
              <input aria-label={t('billing.unitPrice')} type="number" min="0" step="any" style={{ width: 130 }}
                value={item.unitPrice}
                onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, unitPrice: Number(e.target.value) } : x)))} />
              <span className="muted">{money((Number(item.quantity) || 0) * (Number(item.unitPrice) || 0), invoiceForm.currency || 'USD')}</span>
              <button className="btn secondary small" disabled={items.length === 1}
                onClick={() => setItems(items.filter((_, j) => j !== i))}>{t('common.delete')}</button>
            </div>
          ))}
          <div className="row">
            <button className="btn secondary small"
              onClick={() => setItems([...items, { description: '', quantity: 1, unitPrice: 0 }])}>
              {t('billing.addItem')}
            </button>
            <span className="muted">
              {t('billing.subtotal')}: {money(subtotal, invoiceForm.currency || 'USD')} ·{' '}
              {t('billing.tax')}: {money(tax, invoiceForm.currency || 'USD')} ·{' '}
              <strong>{t('billing.total')}: {money(subtotal + tax, invoiceForm.currency || 'USD')}</strong>
            </span>
            <button className="btn small" disabled={busy || items.every((i) => !i.description.trim())}
              onClick={() => act(async () => {
                const body: Record<string, unknown> = {
                  items: items.filter((i) => i.description.trim())
                    .map((i) => ({ description: i.description.trim(), quantity: Number(i.quantity) || 0, unitPrice: Number(i.unitPrice) || 0 })),
                  currency: invoiceForm.currency.trim() || 'USD',
                  taxRate: Number(invoiceForm.taxRate) || 0,
                };
                if (invoiceForm.clientId) body.clientId = invoiceForm.clientId;
                if (invoiceForm.dueDate) body.dueDate = new Date(invoiceForm.dueDate).toISOString();
                await api(`/workspaces/${enc(workspaceId)}/billing/invoices`, { method: 'POST', body });
                setItems([{ description: '', quantity: 1, unitPrice: 0 }]);
                await loadAll();
              }, t('billing.invoiceCreated'))}>{t('billing.createInvoice')}</button>
          </div>
        </>
      )}
      <ul className="clean">
        {invoices.map((inv) => (
          <li key={inv.id}>
            <span>
              <button className="btn secondary small" aria-pressed={inv.id === selectedInvoiceId}
                onClick={() => setSelectedInvoiceId(inv.id === selectedInvoiceId ? '' : inv.id)}>
                {inv.number}
              </button>
              <span className="muted"> · {t('billing.total')} {money(inv.total, inv.currency)}
                {' · '}{t('billing.amountPaid')} {money(inv.amountPaid, inv.currency)}
                {' · '}{t('billing.balance')} {money(inv.total - inv.amountPaid, inv.currency)}
                {inv.dueDate && <> · {t('billing.dueDate')} {fmtDate(inv.dueDate)}</>}</span>
            </span>
            <span className="row">
              {canManage ? (
                <select aria-label={t('billing.status')} style={{ width: 'auto' }} value={inv.status} disabled={busy}
                  onChange={(e) => act(async () => {
                    await api(`/billing/invoices/${enc(inv.id)}`, { method: 'PATCH', body: { status: e.target.value } });
                    await loadAll();
                  })}>
                  {INVOICE_STATUSES.map((s) => <option key={s} value={s}>{t(`billing.invoiceStatus.${s}`)}</option>)}
                </select>
              ) : <span className="badge">{t(`billing.invoiceStatus.${inv.status}`)}</span>}
            </span>
          </li>
        ))}
        {invoices.length === 0 && !loading && <li className="muted">{t('billing.noInvoices')}</li>}
      </ul>

      {canManage && (
        <>
          <h4>{t('billing.recordPayment')}{selectedInvoice ? ` — ${selectedInvoice.number}` : ''}</h4>
          {!selectedInvoice && <p className="muted">{t('billing.selectInvoiceHint')}</p>}
          {selectedInvoice && (
            <div className="row">
              <input aria-label={t('billing.paymentAmount')} placeholder={t('billing.paymentAmount')}
                type="number" min="0" step="any" style={{ width: 140 }} value={paymentForm.amount}
                onChange={(e) => setPaymentForm({ ...paymentForm, amount: e.target.value })} />
              <input aria-label={t('billing.method')} placeholder={t('billing.method')} style={{ width: 160 }}
                value={paymentForm.method}
                onChange={(e) => setPaymentForm({ ...paymentForm, method: e.target.value })} />
              <input aria-label={t('billing.reference')} placeholder={t('billing.reference')}
                value={paymentForm.reference}
                onChange={(e) => setPaymentForm({ ...paymentForm, reference: e.target.value })} />
              <input aria-label={t('billing.note')} placeholder={t('billing.note')} value={paymentForm.note}
                onChange={(e) => setPaymentForm({ ...paymentForm, note: e.target.value })} />
              <button className="btn small" disabled={busy || !paymentForm.amount || !paymentForm.method.trim()}
                onClick={() => act(async () => {
                  const body: Record<string, unknown> = {
                    amount: Number(paymentForm.amount), method: paymentForm.method.trim(),
                  };
                  if (paymentForm.reference.trim()) body.reference = paymentForm.reference.trim();
                  if (paymentForm.note.trim()) body.note = paymentForm.note.trim();
                  await api(`/billing/invoices/${enc(selectedInvoice.id)}/payments`, { method: 'POST', body });
                  setPaymentForm({ amount: '', method: 'manual', reference: '', note: '' });
                  await loadAll();
                }, t('billing.paymentRecorded'))}>{t('billing.recordPayment')}</button>
            </div>
          )}
        </>
      )}

      <h3>{t('billing.payments')}</h3>
      <ul className="clean">
        {payments.map((p) => (
          <li key={p.id}>
            <span>{money(p.amount, p.currency)}
              <span className="muted"> · {p.method}
                {p.reference && <> · {p.reference}</>}
                {' · '}{fmtDate(p.paidAt)}</span>
            </span>
            <span className="badge">{p.status}</span>
          </li>
        ))}
        {payments.length === 0 && !loading && <li className="muted">{t('billing.noPayments')}</li>}
      </ul>
    </section>
  );
}
