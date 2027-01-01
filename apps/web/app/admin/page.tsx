'use client';

/**
 * Phase 9 — Platform Super Admin UI (/admin).
 *
 * Consumes only the existing Phase 8 admin endpoints (platform-service.ts):
 *   GET    /admin/summary
 *   GET    /admin/workspaces?limit&offset   (metadata only, no tenant content)
 *   GET    /admin/feature-flags
 *   PUT    /admin/feature-flags/:key        { enabled, description? }
 *   DELETE /admin/feature-flags/:key
 *   GET    /admin/maintenance
 *   PUT    /admin/maintenance               { enabled, message? }
 *   GET    /admin/audit?limit
 * Phase 10 additions (built next wave; 404 renders an explicit
 * not-available state in their tab, never fake data):
 *   GET    /admin/tickets                  -> { tickets: TicketRow[] }
 *   PATCH  /admin/tickets/:id              { status }
 *   GET    /admin/system                   -> { system: {...} } health/queues/backup
 *
 * Access model is enforced server-side: the API returns 404 for any
 * authenticated user whose email is not on PLATFORM_ADMIN_EMAILS (the admin
 * surface does not disclose itself), and 401 when unauthenticated. This page
 * renders an explicit message for both cases and shows no data — there is
 * no client-side allowlist and no placeholder/fake data anywhere below:
 * every number and row comes from the API responses above.
 *
 * Strings are local to this route (ar/en) so the admin surface does not
 * depend on the shared marketing/dashboard message catalogues; direction
 * and lang follow the global LocaleProvider (RTL for ar, LTR for en), and
 * styling reuses the design tokens / component classes from globals.css.
 */
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api } from '../../lib/api';
import { useLocale, type Locale } from '../../lib/i18n';

// ------------------------------------------------------------------- types

interface Summary {
  store: string;
  counts: { workspaces: number; users: number; projects: number };
  jobs: {
    monitors: { total: number; enabled: number };
    automations: { total: number; active: number };
  };
  featureFlags: { total: number; enabled: number };
  maintenance: { enabled: boolean; message: string };
  errors: {
    scope: string;
    total5xx: number;
    recent: Array<{ at: string; method: string; path: string; status: number; code: string }>;
  };
  uptimeSeconds: number;
  timestamp: string;
}

interface AdminWorkspace {
  id: string; name: string; slug: string; plan: string;
  memberCount: number; projectCount: number; createdAt: string;
}

interface FeatureFlag {
  key: string; enabled: boolean; description: string;
  createdAt: string; updatedAt: string;
}

interface AuditRow {
  id: string; actorId: string | null; action: string;
  entityType: string; entityId: string | null; createdAt: string;
}

interface TicketRow {
  id: string; subject: string; status: string; priority: string | null;
  requester: string | null; workspaceId: string | null;
  createdAt: string | null; updatedAt: string | null;
}

interface QueueRow {
  name: string; waiting: number | null; active: number | null;
  failed: number | null; completed: number | null;
}

interface SystemInfo {
  health: string | null;
  store: string | null;
  version: string | null;
  uptimeSeconds: number | null;
  queues: QueueRow[] | null; // null = not reported by the server
  backup: { status: string | null; lastBackupAt: string | null; nextBackupAt: string | null } | null;
  timestamp: string | null;
}

type Phase = 'loading' | 'ready' | 'not-admin' | 'unauthenticated' | 'error';
type AdminTab = 'overview' | 'tickets' | 'system';
type TabLoad = 'idle' | 'loading' | 'ready' | 'unavailable' | 'error';

const TICKET_STATUSES = ['open', 'in_progress', 'resolved', 'closed'] as const;

const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function parseTickets(payload: unknown): TicketRow[] {
  const root = (payload ?? {}) as Record<string, unknown>;
  const list = (Array.isArray(payload) ? payload : root.tickets ?? []) as unknown[];
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const t = (entry ?? {}) as Record<string, unknown>;
    const id = strOrNull(t.id);
    if (!id) return [];
    return [{
      id,
      subject: strOrNull(t.subject) ?? strOrNull(t.title) ?? id,
      status: strOrNull(t.status) ?? 'open',
      priority: strOrNull(t.priority),
      requester: strOrNull(t.requesterEmail) ?? strOrNull(t.email) ?? strOrNull(t.requesterId),
      workspaceId: strOrNull(t.workspaceId),
      createdAt: strOrNull(t.createdAt),
      updatedAt: strOrNull(t.updatedAt),
    }];
  });
}

function parseSystem(payload: unknown): SystemInfo {
  const root = (payload ?? {}) as Record<string, unknown>;
  const sys = ((root.system ?? root) ?? {}) as Record<string, unknown>;
  const healthRaw = sys.health;
  const health = typeof healthRaw === 'string'
    ? healthRaw
    : strOrNull((healthRaw as Record<string, unknown> | null)?.status) ?? strOrNull(sys.status);
  let queues: QueueRow[] | null = null;
  const queuesRaw = sys.queues;
  if (Array.isArray(queuesRaw)) {
    queues = queuesRaw.map((entry, i) => {
      const q = (entry ?? {}) as Record<string, unknown>;
      return {
        name: strOrNull(q.name) ?? `queue-${i + 1}`,
        waiting: numOrNull(q.waiting) ?? numOrNull(q.waitingCount),
        active: numOrNull(q.active) ?? numOrNull(q.activeCount),
        failed: numOrNull(q.failed) ?? numOrNull(q.failedCount),
        completed: numOrNull(q.completed) ?? numOrNull(q.completedCount),
      };
    });
  } else if (queuesRaw && typeof queuesRaw === 'object') {
    queues = Object.entries(queuesRaw as Record<string, unknown>).map(([name, value]) => {
      const q = (value ?? {}) as Record<string, unknown>;
      return {
        name,
        waiting: numOrNull(q.waiting), active: numOrNull(q.active),
        failed: numOrNull(q.failed), completed: numOrNull(q.completed),
      };
    });
  }
  const backupRaw = sys.backup;
  const backup = backupRaw && typeof backupRaw === 'object'
    ? {
        status: strOrNull((backupRaw as Record<string, unknown>).status),
        lastBackupAt: strOrNull((backupRaw as Record<string, unknown>).lastBackupAt)
          ?? strOrNull((backupRaw as Record<string, unknown>).lastAt),
        nextBackupAt: strOrNull((backupRaw as Record<string, unknown>).nextBackupAt)
          ?? strOrNull((backupRaw as Record<string, unknown>).nextAt),
      }
    : null;
  return {
    health,
    store: strOrNull(sys.store),
    version: strOrNull(sys.version),
    uptimeSeconds: numOrNull(sys.uptimeSeconds),
    queues,
    backup,
    timestamp: strOrNull(sys.timestamp),
  };
}

const PAGE_SIZE = 25;
const FLAG_KEY_RE = /^[a-z][a-z0-9_.-]{1,79}$/;
const MAINTENANCE_KEY = 'maintenance_mode';

// ------------------------------------------------------------------ strings

const STR = {
  ar: {
    title: 'إدارة المنصة',
    subtitle: 'مسؤول عام (Super Admin) — بيانات وصفية فقط، دون أي محتوى لمساحات العمل.',
    toggleLanguage: 'English',
    dashboard: 'لوحة التحكم',
    home: 'الرئيسية',
    refresh: 'تحديث',
    loading: 'جارٍ تحميل بيانات الإدارة…',
    notAdminTitle: 'هذه الصفحة غير متاحة لحسابك',
    notAdminBody:
      'إدارة المنصة مقصورة على مسؤولي المنصة المدرجين في قائمة السماح على الخادم (PLATFORM_ADMIN_EMAILS). أعاد الخادم 404 لحسابك، لذلك لا تُعرض أي بيانات هنا. إن كنت مسؤول المنصة، تأكد من تسجيل الدخول بالبريد المدرج في قائمة السماح.',
    unauthTitle: 'يلزم تسجيل الدخول',
    unauthBody: 'سجّل الدخول بحساب مسؤول المنصة لعرض هذه الصفحة.',
    login: 'تسجيل الدخول',
    loadError: 'تعذّر تحميل بيانات الإدارة',
    retry: 'إعادة المحاولة',
    summary: 'ملخص المنصة',
    workspaces: 'مساحات العمل',
    users: 'المستخدمون',
    projects: 'المشاريع',
    monitors: 'المراقبات (مفعّلة/الكل)',
    automations: 'الأتمتة (نشطة/الكل)',
    flagsEnabled: 'أعلام مفعّلة/الكل',
    errors5xx: 'أخطاء 5xx (هذه العملية)',
    uptime: 'زمن تشغيل العملية',
    store: 'مخزن البيانات',
    updatedAt: 'آخر تحديث من الخادم',
    seconds: 'ث',
    recentErrors: 'أحدث أخطاء 5xx',
    noErrors: 'لا أخطاء 5xx مسجلة في هذه العملية.',
    maintenance: 'وضع الصيانة',
    maintenanceOn: 'الصيانة مفعّلة — الـAPI يعيد 503 لغير مسارات الإدارة والصحة.',
    maintenanceOff: 'الصيانة متوقفة — المنصة تعمل طبيعيًا.',
    maintenanceMessage: 'رسالة الصيانة المعروضة للعملاء (اختياري)',
    enableMaintenance: 'تفعيل الصيانة',
    disableMaintenance: 'إيقاف الصيانة',
    confirmEnableMaintenance: 'تفعيل وضع الصيانة سيوقف الـAPI عن جميع المستخدمين (503) عدا مسارات الإدارة والصحة. متابعة؟',
    featureFlags: 'أعلام الميزات',
    noFlags: 'لا أعلام ميزات بعد. أنشئ أول علم أدناه.',
    colKey: 'المفتاح',
    colState: 'الحالة',
    colDescription: 'الوصف',
    colUpdated: 'آخر تحديث',
    colActions: 'إجراءات',
    enabled: 'مفعّل',
    disabled: 'متوقف',
    enable: 'تفعيل',
    disable: 'إيقاف',
    del: 'حذف',
    confirmDeleteFlag: 'حذف علم الميزة هذا نهائيًا؟',
    managedAbove: 'يُدار من قسم الصيانة أعلاه',
    newFlag: 'علم ميزة جديد',
    flagKey: 'المفتاح (a-z, 0-9, _ . -)',
    flagKeyInvalid: 'المفتاح يجب أن يطابق ^[a-z][a-z0-9_.-]{1,79}$',
    flagDescription: 'الوصف (اختياري)',
    createFlag: 'إنشاء / تحديث العلم',
    workspacesTitle: 'مساحات العمل (بيانات وصفية)',
    noWorkspaces: 'لا مساحات عمل بعد.',
    colName: 'الاسم',
    colSlug: 'المعرّف',
    colPlan: 'الخطة',
    colMembers: 'الأعضاء',
    colProjects: 'المشاريع',
    colCreated: 'أُنشئت',
    prev: 'السابق',
    next: 'التالي',
    pageOf: (from: number, to: number, total: number) => `عرض ${from}–${to} من ${total}`,
    audit: 'سجل تدقيق الإدارة',
    noAudit: 'لا إجراءات إدارية مسجلة بعد.',
    colAction: 'الإجراء',
    colEntity: 'الكيان',
    colWhen: 'الوقت',
    saving: 'جارٍ الحفظ…',
    actionFailed: 'فشل الإجراء',
    saved: 'تم الحفظ.',
    skip: 'تخطَّ إلى المحتوى',
    tabOverview: 'نظرة عامة',
    tabTickets: 'تذاكر الدعم',
    tabSystem: 'صحة النظام',
    ticketsTitle: 'تذاكر الدعم',
    ticketsHint: 'تذاكر دعم المنصة. تغيير الحالة يُحفظ على الخادم فوراً.',
    ticketsLoading: 'جارٍ تحميل التذاكر…',
    ticketsEmpty: 'لا تذاكر دعم بعد.',
    ticketsUnavailable: 'تذاكر الدعم غير متاحة على هذا الخادم بعد (404/501) — لم تُبنَ نقطة النهاية بعد، ولا تُعرض بيانات وهمية.',
    ticketsError: 'تعذّر تحميل التذاكر',
    colSubject: 'الموضوع',
    colStatus: 'الحالة',
    colPriority: 'الأولوية',
    colRequester: 'مقدّم الطلب',
    colWorkspace: 'مساحة العمل',
    ticketStatus: { open: 'مفتوحة', in_progress: 'قيد المعالجة', resolved: 'حُلّت', closed: 'مغلقة' },
    ticketUpdateFailed: 'تعذّر تحديث حالة التذكرة',
    systemTitle: 'صحة النظام',
    systemHint: 'صحة الخدمة وطوابير المهام وحالة النسخ الاحتياطي كما يبلّغها الخادم.',
    systemLoading: 'جارٍ تحميل حالة النظام…',
    systemUnavailable: 'حالة النظام غير متاحة على هذا الخادم بعد (404/501) — لم تُبنَ نقطة النهاية بعد، ولا تُعرض بيانات وهمية.',
    systemError: 'تعذّر تحميل حالة النظام',
    systemHealth: 'الصحة',
    systemVersion: 'الإصدار',
    queues: 'طوابير المهام',
    queuesEmpty: 'لا طوابير مبلّغة من الخادم.',
    queuesNotReported: 'الخادم لم يبلّغ عن طوابير (غير مهيأة أو غير مفعّلة).',
    colQueue: 'الطابور',
    colWaiting: 'بالانتظار',
    colActive: 'نشطة',
    colFailed: 'فاشلة',
    colCompleted: 'مكتملة',
    backup: 'النسخ الاحتياطي',
    backupStatus: 'الحالة',
    backupLast: 'آخر نسخة',
    backupNext: 'النسخة التالية',
    backupNotReported: 'الخادم لم يبلّغ عن حالة نسخ احتياطي (غير مهيأ أو غير مفعّل).',
    notReported: 'غير مبلّغ',
  },
  en: {
    title: 'Platform Admin',
    subtitle: 'Super Admin — metadata only, never tenant content.',
    toggleLanguage: 'العربية',
    dashboard: 'Dashboard',
    home: 'Home',
    refresh: 'Refresh',
    loading: 'Loading admin data…',
    notAdminTitle: 'This page is not available for your account',
    notAdminBody:
      'Platform administration is restricted to platform admins on the server allowlist (PLATFORM_ADMIN_EMAILS). The server returned 404 for your account, so no data is shown here. If you are the platform admin, make sure you are signed in with the allowlisted email.',
    unauthTitle: 'Sign-in required',
    unauthBody: 'Sign in with a platform admin account to view this page.',
    login: 'Sign in',
    loadError: 'Could not load admin data',
    retry: 'Retry',
    summary: 'Platform summary',
    workspaces: 'Workspaces',
    users: 'Users',
    projects: 'Projects',
    monitors: 'Monitors (enabled/total)',
    automations: 'Automations (active/total)',
    flagsEnabled: 'Flags enabled/total',
    errors5xx: '5xx errors (this process)',
    uptime: 'Process uptime',
    store: 'Data store',
    updatedAt: 'Server timestamp',
    seconds: 's',
    recentErrors: 'Recent 5xx errors',
    noErrors: 'No 5xx errors recorded in this process.',
    maintenance: 'Maintenance mode',
    maintenanceOn: 'Maintenance is ON — the API returns 503 except admin/health routes.',
    maintenanceOff: 'Maintenance is off — the platform is operating normally.',
    maintenanceMessage: 'Maintenance message shown to clients (optional)',
    enableMaintenance: 'Enable maintenance',
    disableMaintenance: 'Disable maintenance',
    confirmEnableMaintenance: 'Enabling maintenance mode will make the API return 503 to all users except admin/health routes. Continue?',
    featureFlags: 'Feature flags',
    noFlags: 'No feature flags yet. Create the first one below.',
    colKey: 'Key',
    colState: 'State',
    colDescription: 'Description',
    colUpdated: 'Updated',
    colActions: 'Actions',
    enabled: 'Enabled',
    disabled: 'Disabled',
    enable: 'Enable',
    disable: 'Disable',
    del: 'Delete',
    confirmDeleteFlag: 'Delete this feature flag permanently?',
    managedAbove: 'Managed in the maintenance section above',
    newFlag: 'New feature flag',
    flagKey: 'Key (a-z, 0-9, _ . -)',
    flagKeyInvalid: 'Key must match ^[a-z][a-z0-9_.-]{1,79}$',
    flagDescription: 'Description (optional)',
    createFlag: 'Create / update flag',
    workspacesTitle: 'Workspaces (metadata)',
    noWorkspaces: 'No workspaces yet.',
    colName: 'Name',
    colSlug: 'Slug',
    colPlan: 'Plan',
    colMembers: 'Members',
    colProjects: 'Projects',
    colCreated: 'Created',
    prev: 'Previous',
    next: 'Next',
    pageOf: (from: number, to: number, total: number) => `Showing ${from}–${to} of ${total}`,
    audit: 'Admin audit log',
    noAudit: 'No admin actions recorded yet.',
    colAction: 'Action',
    colEntity: 'Entity',
    colWhen: 'When',
    saving: 'Saving…',
    actionFailed: 'Action failed',
    saved: 'Saved.',
    skip: 'Skip to content',
    tabOverview: 'Overview',
    tabTickets: 'Support tickets',
    tabSystem: 'System health',
    ticketsTitle: 'Support tickets',
    ticketsHint: 'Platform support tickets. Status changes are saved on the server immediately.',
    ticketsLoading: 'Loading tickets…',
    ticketsEmpty: 'No support tickets yet.',
    ticketsUnavailable: 'Support tickets are not available on this server yet (404/501) — the endpoint is not built yet, and no placeholder data is shown.',
    ticketsError: 'Could not load tickets',
    colSubject: 'Subject',
    colStatus: 'Status',
    colPriority: 'Priority',
    colRequester: 'Requester',
    colWorkspace: 'Workspace',
    ticketStatus: { open: 'Open', in_progress: 'In progress', resolved: 'Resolved', closed: 'Closed' },
    ticketUpdateFailed: 'Could not update the ticket status',
    systemTitle: 'System health',
    systemHint: 'Service health, job queues, and backup status as reported by the server.',
    systemLoading: 'Loading system status…',
    systemUnavailable: 'System status is not available on this server yet (404/501) — the endpoint is not built yet, and no placeholder data is shown.',
    systemError: 'Could not load system status',
    systemHealth: 'Health',
    systemVersion: 'Version',
    queues: 'Job queues',
    queuesEmpty: 'No queues reported by the server.',
    queuesNotReported: 'The server did not report queues (not configured or not enabled).',
    colQueue: 'Queue',
    colWaiting: 'Waiting',
    colActive: 'Active',
    colFailed: 'Failed',
    colCompleted: 'Completed',
    backup: 'Backup',
    backupStatus: 'Status',
    backupLast: 'Last backup',
    backupNext: 'Next backup',
    backupNotReported: 'The server did not report backup status (not configured or not enabled).',
    notReported: 'Not reported',
  },
} as const;

type Strings = (typeof STR)[Locale];

function fmtDate(iso: string, locale: Locale): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(locale === 'ar' ? 'ar' : 'en');
}

function fmtUptime(totalSeconds: number, s: Strings): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const sec = totalSeconds % 60;
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${sec}${s.seconds}` : `${sec}${s.seconds}`;
}

// --------------------------------------------------------------------- page

export default function AdminPage() {
  const { locale, toggleLocale } = useLocale();
  const s = STR[locale];

  const [phase, setPhase] = useState<Phase>('loading');
  const [loadError, setLoadError] = useState('');
  const [summary, setSummary] = useState<Summary | null>(null);
  const [workspaces, setWorkspaces] = useState<AdminWorkspace[]>([]);
  const [wsTotal, setWsTotal] = useState(0);
  const [wsOffset, setWsOffset] = useState(0);
  const [flags, setFlags] = useState<FeatureFlag[]>([]);
  const [maintenance, setMaintenance] = useState<{ enabled: boolean; message: string } | null>(null);
  const [maintenanceMsg, setMaintenanceMsg] = useState('');
  const [audit, setAudit] = useState<AuditRow[]>([]);
  // Phase 10 tabs: tickets + system health load lazily on first open.
  const [adminTab, setAdminTab] = useState<AdminTab>('overview');
  const [tickets, setTickets] = useState<TicketRow[]>([]);
  const [ticketsState, setTicketsState] = useState<TabLoad>('idle');
  const [ticketsError, setTicketsError] = useState('');
  const [ticketBusyId, setTicketBusyId] = useState('');
  const [system, setSystem] = useState<SystemInfo | null>(null);
  const [systemState, setSystemState] = useState<TabLoad>('idle');
  const [systemError, setSystemError] = useState('');

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [newKey, setNewKey] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newEnabled, setNewEnabled] = useState(false);
  const [keyError, setKeyError] = useState('');

  const offsetRef = useRef(0);
  offsetRef.current = wsOffset;

  const load = useCallback(async (offset: number) => {
    setPhase('loading');
    setLoadError('');
    try {
      // Summary first: it is the access probe. 404 => not a platform admin,
      // 401 => not signed in; in both cases nothing else is requested/shown.
      const sum = await api<{ summary: Summary }>('/admin/summary');
      const [ws, fl, mt, au] = await Promise.all([
        api<{ workspaces: AdminWorkspace[]; total: number }>(
          `/admin/workspaces?limit=${PAGE_SIZE}&offset=${offset}`,
        ),
        api<{ featureFlags: FeatureFlag[] }>('/admin/feature-flags'),
        api<{ maintenance: { enabled: boolean; message: string } }>('/admin/maintenance'),
        api<{ audit: AuditRow[] }>('/admin/audit?limit=50'),
      ]);
      setSummary(sum.summary);
      setWorkspaces(ws.workspaces);
      setWsTotal(ws.total);
      setFlags(fl.featureFlags);
      setMaintenance(mt.maintenance);
      setMaintenanceMsg(mt.maintenance.message);
      setAudit(au.audit);
      setPhase('ready');
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setPhase('not-admin');
      else if (err instanceof ApiError && err.status === 401) setPhase('unauthenticated');
      else {
        setLoadError(err instanceof Error ? err.message : String(err));
        setPhase('error');
      }
    }
  }, []);

  useEffect(() => { void load(0); }, [load]);

  const loadTickets = useCallback(async () => {
    setTicketsState('loading');
    setTicketsError('');
    try {
      setTickets(parseTickets(await api<unknown>('/admin/tickets')));
      setTicketsState('ready');
    } catch (err) {
      // Summary probe already proved admin access, so 404/501 here means
      // the tickets endpoint is not built yet — say so honestly.
      if (err instanceof ApiError && (err.status === 404 || err.status === 501)) {
        setTicketsState('unavailable');
      } else if (err instanceof ApiError && err.status === 401) setPhase('unauthenticated');
      else {
        setTicketsError(err instanceof Error ? err.message : String(err));
        setTicketsState('error');
      }
    }
  }, []);

  const loadSystem = useCallback(async () => {
    setSystemState('loading');
    setSystemError('');
    try {
      setSystem(parseSystem(await api<unknown>('/admin/system')));
      setSystemState('ready');
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 501)) {
        setSystemState('unavailable');
      } else if (err instanceof ApiError && err.status === 401) setPhase('unauthenticated');
      else {
        setSystemError(err instanceof Error ? err.message : String(err));
        setSystemState('error');
      }
    }
  }, []);

  const openTab = useCallback((next: AdminTab) => {
    setAdminTab(next);
    if (next === 'tickets') void loadTickets();
    if (next === 'system') void loadSystem();
  }, [loadTickets, loadSystem]);

  const updateTicketStatus = useCallback(async (ticket: TicketRow, status: string) => {
    setTicketBusyId(ticket.id);
    setNotice('');
    setActionError('');
    try {
      await api(`/admin/tickets/${encodeURIComponent(ticket.id)}`, {
        method: 'PATCH', body: { status },
      });
      await loadTickets();
      setNotice(STR[locale].saved);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      setActionError(`${STR[locale].ticketUpdateFailed}: ${detail}`);
    } finally {
      setTicketBusyId('');
    }
  }, [loadTickets, locale]);

  /** Run a mutation, then reload everything from the API (no optimistic data). */
  const mutate = useCallback(async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setNotice('');
    setActionError('');
    try {
      await fn();
      await load(offsetRef.current);
      setNotice(STR[locale].saved);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setPhase('not-admin');
      else if (err instanceof ApiError && err.status === 401) setPhase('unauthenticated');
      else setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [load, locale]);

  const toggleMaintenance = () => {
    if (!maintenance) return;
    const next = !maintenance.enabled;
    if (next && !window.confirm(s.confirmEnableMaintenance)) return;
    void mutate(() =>
      api('/admin/maintenance', { method: 'PUT', body: { enabled: next, message: maintenanceMsg } }),
    );
  };

  const toggleFlag = (flag: FeatureFlag) =>
    void mutate(() =>
      api(`/admin/feature-flags/${encodeURIComponent(flag.key)}`, {
        method: 'PUT',
        body: { enabled: !flag.enabled, description: flag.description },
      }),
    );

  const deleteFlag = (flag: FeatureFlag) => {
    if (!window.confirm(s.confirmDeleteFlag)) return;
    void mutate(() =>
      api(`/admin/feature-flags/${encodeURIComponent(flag.key)}`, { method: 'DELETE' }),
    );
  };

  const submitFlag = (e: React.FormEvent) => {
    e.preventDefault();
    const key = newKey.trim();
    if (!FLAG_KEY_RE.test(key)) {
      setKeyError(s.flagKeyInvalid);
      return;
    }
    setKeyError('');
    void mutate(async () => {
      await api(`/admin/feature-flags/${encodeURIComponent(key)}`, {
        method: 'PUT',
        body: { enabled: newEnabled, description: newDesc.trim() },
      });
      setNewKey('');
      setNewDesc('');
      setNewEnabled(false);
    });
  };

  const goPage = (offset: number) => {
    setWsOffset(offset);
    void load(offset);
  };

  const header = (
    <header>
      <a className="skip-link" href="#main">{s.skip}</a>
      <nav className="nav" aria-label={s.title}>
        <Link className="logo" href="/">DevPilot <span>AI</span></Link>
        <span className="row">
          <Link href="/dashboard">{s.dashboard}</Link>
          <button
            className="btn secondary" type="button" onClick={toggleLocale}
            lang={locale === 'ar' ? 'en' : 'ar'}
          >
            {s.toggleLanguage}
          </button>
        </span>
      </nav>
    </header>
  );

  if (phase !== 'ready') {
    return (
      <div className="wrap wrap-wide">
        {header}
        <main id="main" tabIndex={-1}>
          <h1>{s.title}</h1>
          {phase === 'loading' && (
            <p className="muted" role="status" aria-busy="true">{s.loading}</p>
          )}
          {phase === 'not-admin' && (
            <section className="panel" role="alert">
              <h2>{s.notAdminTitle}</h2>
              <p className="muted">{s.notAdminBody}</p>
              <p><Link href="/dashboard">{s.dashboard}</Link></p>
            </section>
          )}
          {phase === 'unauthenticated' && (
            <section className="panel" role="alert">
              <h2>{s.unauthTitle}</h2>
              <p className="muted">{s.unauthBody}</p>
              <p><Link className="btn" href="/login">{s.login}</Link></p>
            </section>
          )}
          {phase === 'error' && (
            <section className="panel" role="alert">
              <h2>{s.loadError}</h2>
              <p className="error">{loadError}</p>
              <button className="btn" type="button" onClick={() => void load(wsOffset)}>
                {s.retry}
              </button>
            </section>
          )}
        </main>
      </div>
    );
  }

  const from = wsTotal === 0 ? 0 : wsOffset + 1;
  const to = wsOffset + workspaces.length;

  return (
    <div className="wrap wrap-wide">
      {header}
      <main id="main" tabIndex={-1}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div>
            <h1>{s.title}</h1>
            <p className="muted">{s.subtitle}</p>
          </div>
          <button
            className="btn secondary" type="button" disabled={busy}
            onClick={() => void load(wsOffset)}
          >
            {s.refresh}
          </button>
        </div>

        {notice && <p className="notice" role="status">{notice}</p>}
        {actionError && (
          <p className="error" role="alert">{s.actionFailed}: {actionError}</p>
        )}
        {busy && <p className="muted" role="status" aria-busy="true">{s.saving}</p>}

        <div
          className="tabs" role="tablist" aria-label={s.title}
          onKeyDown={(e) => {
            const order: AdminTab[] = ['overview', 'tickets', 'system'];
            const idx = order.indexOf(adminTab);
            let next: AdminTab | null = null;
            if (e.key === 'ArrowRight') next = order[(idx + 1) % order.length];
            else if (e.key === 'ArrowLeft') next = order[(idx + order.length - 1) % order.length];
            else if (e.key === 'Home') next = order[0];
            else if (e.key === 'End') next = order[order.length - 1];
            if (next) {
              e.preventDefault();
              openTab(next);
              document.getElementById(`admin-tab-${next}`)?.focus();
            }
          }}
        >
          {(['overview', 'tickets', 'system'] as AdminTab[]).map((key) => (
            <button
              key={key} id={`admin-tab-${key}`} className="btn secondary" type="button"
              role="tab" aria-selected={adminTab === key}
              aria-controls={`admin-panel-${key}`}
              tabIndex={adminTab === key ? 0 : -1}
              onClick={() => openTab(key)}
            >
              {key === 'overview' ? s.tabOverview : key === 'tickets' ? s.tabTickets : s.tabSystem}
            </button>
          ))}
        </div>

        {adminTab === 'tickets' && (
          <section
            className="panel" role="tabpanel" id="admin-panel-tickets"
            aria-labelledby="admin-tab-tickets"
          >
            <h2>{s.ticketsTitle}</h2>
            <p className="muted">{s.ticketsHint}</p>
            {ticketsState === 'loading' && (
              <p className="muted" role="status" aria-busy="true">{s.ticketsLoading}</p>
            )}
            {ticketsState === 'unavailable' && (
              <p className="notice" role="alert">{s.ticketsUnavailable}</p>
            )}
            {ticketsState === 'error' && (
              <p className="error" role="alert">
                {s.ticketsError}: {ticketsError}{' '}
                <button className="btn secondary small" type="button" onClick={() => void loadTickets()}>
                  {s.retry}
                </button>
              </p>
            )}
            {ticketsState === 'ready' && tickets.length === 0 && (
              <p className="muted">{s.ticketsEmpty}</p>
            )}
            {ticketsState === 'ready' && tickets.length > 0 && (
              <div style={{ overflowX: 'auto' }}>
                <table className="list">
                  <thead>
                    <tr>
                      <th>{s.colSubject}</th><th>{s.colStatus}</th><th>{s.colPriority}</th>
                      <th>{s.colRequester}</th><th>{s.colWorkspace}</th><th>{s.colCreated}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tickets.map((ticket) => (
                      <tr key={ticket.id}>
                        <td>{ticket.subject}</td>
                        <td>
                          <label className="sr-only" htmlFor={`ticket-status-${ticket.id}`}>
                            {s.colStatus} — {ticket.subject}
                          </label>
                          <select
                            id={`ticket-status-${ticket.id}`} value={ticket.status}
                            disabled={ticketBusyId === ticket.id}
                            onChange={(e) => void updateTicketStatus(ticket, e.target.value)}
                          >
                            {!(TICKET_STATUSES as readonly string[]).includes(ticket.status) && (
                              <option value={ticket.status}>{ticket.status}</option>
                            )}
                            {TICKET_STATUSES.map((status) => (
                              <option key={status} value={status}>{s.ticketStatus[status]}</option>
                            ))}
                          </select>
                        </td>
                        <td>{ticket.priority ? <span className="badge">{ticket.priority}</span> : '—'}</td>
                        <td dir="ltr">{ticket.requester ?? '—'}</td>
                        <td dir="ltr">{ticket.workspaceId ?? '—'}</td>
                        <td className="muted">{ticket.createdAt ? fmtDate(ticket.createdAt, locale) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {adminTab === 'system' && (
          <section
            className="panel" role="tabpanel" id="admin-panel-system"
            aria-labelledby="admin-tab-system"
          >
            <h2>{s.systemTitle}</h2>
            <p className="muted">{s.systemHint}</p>
            {systemState === 'loading' && (
              <p className="muted" role="status" aria-busy="true">{s.systemLoading}</p>
            )}
            {systemState === 'unavailable' && (
              <p className="notice" role="alert">{s.systemUnavailable}</p>
            )}
            {systemState === 'error' && (
              <p className="error" role="alert">
                {s.systemError}: {systemError}{' '}
                <button className="btn secondary small" type="button" onClick={() => void loadSystem()}>
                  {s.retry}
                </button>
              </p>
            )}
            {systemState === 'ready' && system && (
              <>
                <div className="stat-grid">
                  <div className="stat-card">
                    <div className="value">{system.health ?? s.notReported}</div>
                    <div className="label">{s.systemHealth}</div>
                  </div>
                  <div className="stat-card">
                    <div className="value">{system.store ?? s.notReported}</div>
                    <div className="label">{s.store}</div>
                  </div>
                  <div className="stat-card">
                    <div className="value">{system.version ?? s.notReported}</div>
                    <div className="label">{s.systemVersion}</div>
                  </div>
                  <div className="stat-card">
                    <div className="value">
                      {system.uptimeSeconds !== null ? fmtUptime(system.uptimeSeconds, s) : s.notReported}
                    </div>
                    <div className="label">{s.uptime}</div>
                  </div>
                </div>
                {system.timestamp && (
                  <p className="muted">{s.updatedAt}: {fmtDate(system.timestamp, locale)}</p>
                )}
                <h3>{s.queues}</h3>
                {system.queues === null && <p className="muted">{s.queuesNotReported}</p>}
                {system.queues !== null && system.queues.length === 0 && (
                  <p className="muted">{s.queuesEmpty}</p>
                )}
                {system.queues !== null && system.queues.length > 0 && (
                  <div style={{ overflowX: 'auto' }}>
                    <table className="list">
                      <thead>
                        <tr>
                          <th>{s.colQueue}</th><th>{s.colWaiting}</th><th>{s.colActive}</th>
                          <th>{s.colFailed}</th><th>{s.colCompleted}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {system.queues.map((q) => (
                          <tr key={q.name}>
                            <td dir="ltr"><code>{q.name}</code></td>
                            <td>{q.waiting ?? '—'}</td>
                            <td>{q.active ?? '—'}</td>
                            <td>{q.failed ?? '—'}</td>
                            <td>{q.completed ?? '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <h3>{s.backup}</h3>
                {system.backup === null ? (
                  <p className="muted">{s.backupNotReported}</p>
                ) : (
                  <ul className="clean">
                    <li><span>{s.backupStatus}</span><span className="badge">{system.backup.status ?? s.notReported}</span></li>
                    <li>
                      <span>{s.backupLast}</span>
                      <span className="muted">
                        {system.backup.lastBackupAt ? fmtDate(system.backup.lastBackupAt, locale) : s.notReported}
                      </span>
                    </li>
                    <li>
                      <span>{s.backupNext}</span>
                      <span className="muted">
                        {system.backup.nextBackupAt ? fmtDate(system.backup.nextBackupAt, locale) : s.notReported}
                      </span>
                    </li>
                  </ul>
                )}
              </>
            )}
          </section>
        )}

        {adminTab === 'overview' && (
        <div role="tabpanel" id="admin-panel-overview" aria-labelledby="admin-tab-overview">
        {/* ------------------------------------------------ summary */}
        {summary && (
          <section aria-label={s.summary}>
            <h2>{s.summary}</h2>
            <div className="stat-grid">
              <div className="stat-card"><div className="value">{summary.counts.workspaces}</div><div className="label">{s.workspaces}</div></div>
              <div className="stat-card"><div className="value">{summary.counts.users}</div><div className="label">{s.users}</div></div>
              <div className="stat-card"><div className="value">{summary.counts.projects}</div><div className="label">{s.projects}</div></div>
              <div className="stat-card"><div className="value">{summary.jobs.monitors.enabled}/{summary.jobs.monitors.total}</div><div className="label">{s.monitors}</div></div>
              <div className="stat-card"><div className="value">{summary.jobs.automations.active}/{summary.jobs.automations.total}</div><div className="label">{s.automations}</div></div>
              <div className="stat-card"><div className="value">{summary.featureFlags.enabled}/{summary.featureFlags.total}</div><div className="label">{s.flagsEnabled}</div></div>
              <div className={`stat-card${summary.errors.total5xx > 0 ? ' warn' : ' good'}`}>
                <div className="value">{summary.errors.total5xx}</div><div className="label">{s.errors5xx}</div>
              </div>
              <div className="stat-card"><div className="value">{fmtUptime(summary.uptimeSeconds, s)}</div><div className="label">{s.uptime}</div></div>
            </div>
            <p className="muted">
              {s.store}: <span className="badge">{summary.store}</span>{' · '}
              {s.updatedAt}: {fmtDate(summary.timestamp, locale)}
            </p>
            <h3>{s.recentErrors}</h3>
            {summary.errors.recent.length === 0 ? (
              <p className="muted">{s.noErrors}</p>
            ) : (
              <ul className="clean">
                {summary.errors.recent.map((e, i) => (
                  <li key={`${e.at}-${i}`}>
                    <span dir="ltr">{e.method} {e.path} → {e.status} ({e.code})</span>
                    <span className="muted">{fmtDate(e.at, locale)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {/* ------------------------------------------------ maintenance */}
        {maintenance && (
          <section className="panel" aria-label={s.maintenance}>
            <h2>{s.maintenance}</h2>
            <p role="status">
              <span className={`status-dot${maintenance.enabled ? ' unreachable' : ' ok'}`} aria-hidden="true" />
              {maintenance.enabled ? s.maintenanceOn : s.maintenanceOff}
            </p>
            <label htmlFor="maintenance-message">{s.maintenanceMessage}</label>
            <textarea
              id="maintenance-message" rows={2} maxLength={500}
              value={maintenanceMsg}
              onChange={(e) => setMaintenanceMsg(e.target.value)}
            />
            <p>
              <button
                className={`btn${maintenance.enabled ? ' secondary' : ' danger'}`}
                type="button" disabled={busy} onClick={toggleMaintenance}
                aria-pressed={maintenance.enabled}
              >
                {maintenance.enabled ? s.disableMaintenance : s.enableMaintenance}
              </button>
            </p>
          </section>
        )}

        {/* ------------------------------------------------ feature flags */}
        <section className="panel" aria-label={s.featureFlags}>
          <h2>{s.featureFlags}</h2>
          {flags.length === 0 ? (
            <p className="muted">{s.noFlags}</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="list">
                <thead>
                  <tr>
                    <th>{s.colKey}</th><th>{s.colState}</th><th>{s.colDescription}</th>
                    <th>{s.colUpdated}</th><th>{s.colActions}</th>
                  </tr>
                </thead>
                <tbody>
                  {flags.map((flag) => (
                    <tr key={flag.key}>
                      <td dir="ltr"><code>{flag.key}</code></td>
                      <td>
                        <span className="badge">{flag.enabled ? s.enabled : s.disabled}</span>
                      </td>
                      <td>{flag.description || '—'}</td>
                      <td className="muted">{fmtDate(flag.updatedAt, locale)}</td>
                      <td>
                        <span className="row">
                          <button
                            className="btn small secondary" type="button" disabled={busy}
                            onClick={() => toggleFlag(flag)} aria-pressed={flag.enabled}
                          >
                            {flag.enabled ? s.disable : s.enable}
                          </button>
                          {flag.key === MAINTENANCE_KEY ? (
                            <span className="muted">{s.managedAbove}</span>
                          ) : (
                            <button
                              className="btn small danger" type="button" disabled={busy}
                              onClick={() => deleteFlag(flag)}
                            >
                              {s.del}
                            </button>
                          )}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h3>{s.newFlag}</h3>
          <form onSubmit={submitFlag}>
            <div className="form-grid">
              <div>
                <label htmlFor="flag-key">{s.flagKey}</label>
                <input
                  id="flag-key" dir="ltr" value={newKey} maxLength={80}
                  onChange={(e) => setNewKey(e.target.value)} required
                  aria-invalid={keyError ? true : undefined}
                />
                {keyError && <p className="error" role="alert">{keyError}</p>}
              </div>
              <div>
                <label htmlFor="flag-desc">{s.flagDescription}</label>
                <input
                  id="flag-desc" value={newDesc} maxLength={500}
                  onChange={(e) => setNewDesc(e.target.value)}
                />
              </div>
            </div>
            <label className="check-row">
              <input
                type="checkbox" checked={newEnabled}
                onChange={(e) => setNewEnabled(e.target.checked)}
              />
              {s.enabled}
            </label>
            <button className="btn" type="submit" disabled={busy}>{s.createFlag}</button>
          </form>
        </section>

        {/* ------------------------------------------------ workspaces */}
        <section className="panel" aria-label={s.workspacesTitle}>
          <h2>{s.workspacesTitle}</h2>
          {workspaces.length === 0 ? (
            <p className="muted">{s.noWorkspaces}</p>
          ) : (
            <>
              <div style={{ overflowX: 'auto' }}>
                <table className="list">
                  <thead>
                    <tr>
                      <th>{s.colName}</th><th>{s.colSlug}</th><th>{s.colPlan}</th>
                      <th>{s.colMembers}</th><th>{s.colProjects}</th><th>{s.colCreated}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {workspaces.map((w) => (
                      <tr key={w.id}>
                        <td>{w.name}</td>
                        <td dir="ltr"><code>{w.slug}</code></td>
                        <td><span className="badge">{w.plan}</span></td>
                        <td>{w.memberCount}</td>
                        <td>{w.projectCount}</td>
                        <td className="muted">{fmtDate(w.createdAt, locale)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="row" style={{ justifyContent: 'space-between', marginTop: 12 }}>
                <span className="muted">{s.pageOf(from, to, wsTotal)}</span>
                <span className="row">
                  <button
                    className="btn small secondary" type="button"
                    disabled={busy || wsOffset === 0}
                    onClick={() => goPage(Math.max(0, wsOffset - PAGE_SIZE))}
                  >
                    {s.prev}
                  </button>
                  <button
                    className="btn small secondary" type="button"
                    disabled={busy || to >= wsTotal}
                    onClick={() => goPage(wsOffset + PAGE_SIZE)}
                  >
                    {s.next}
                  </button>
                </span>
              </div>
            </>
          )}
        </section>

        {/* ------------------------------------------------ audit */}
        <section className="panel" aria-label={s.audit}>
          <h2>{s.audit}</h2>
          {audit.length === 0 ? (
            <p className="muted">{s.noAudit}</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="list">
                <thead>
                  <tr><th>{s.colAction}</th><th>{s.colEntity}</th><th>{s.colWhen}</th></tr>
                </thead>
                <tbody>
                  {audit.map((row) => (
                    <tr key={row.id}>
                      <td dir="ltr"><code>{row.action}</code></td>
                      <td dir="ltr">{row.entityType}{row.entityId ? `: ${row.entityId}` : ''}</td>
                      <td className="muted">{fmtDate(row.createdAt, locale)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        </div>
        )}
      </main>
    </div>
  );
}
