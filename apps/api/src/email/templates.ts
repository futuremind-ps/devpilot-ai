/**
 * Phase 9 — transactional email templates, Arabic + English.
 *
 * Every variable is HTML-escaped before interpolation. Arabic renders with
 * dir="rtl" lang="ar"; English dir="ltr". Brand tokens mirror AGENTS.md
 * (#7025D9 primary, #101B3D navy). Inline styles only (email clients strip
 * <style> and external CSS); logical properties are not reliable in mail
 * clients, so alignment is set explicitly per direction.
 */
import type { EmailLocale } from './types';

export const EMAIL_TEMPLATE_KINDS = [
  'welcome',
  'verification',
  'reset',
  'invitation',
  'task-assigned',
  'security-alert',
  'project-update',
  'invoice',
  'subscription',
] as const;
export type EmailTemplateKind = (typeof EMAIL_TEMPLATE_KINDS)[number];

/** Template variables. Unknown keys are ignored; missing keys render as ''. */
export type EmailTemplateData = Record<string, string | number | undefined>;

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

interface TemplateCopy {
  subject: string;
  heading: string;
  /** Paragraphs; `{var}` placeholders. Paragraphs that end up empty are dropped. */
  paragraphs: string[];
  ctaLabel?: string;
  /** Data key holding the CTA URL (default actionUrl). */
  ctaUrlKey?: string;
  footerNote?: string;
}

const APP = 'DevPilot AI';

const COPY: Record<EmailTemplateKind, Record<EmailLocale, TemplateCopy>> = {
  welcome: {
    en: {
      subject: `Welcome to ${APP}`,
      heading: 'Welcome aboard, {name}',
      paragraphs: [
        'Your {appName} account is ready. Create a workspace, invite your team, and let AI help you plan, review, and ship.',
        'If you did not create this account, you can ignore this email.',
      ],
      ctaLabel: 'Open your dashboard',
    },
    ar: {
      subject: `مرحباً بك في ${APP}`,
      heading: 'أهلاً بك، {name}',
      paragraphs: [
        'حسابك في {appName} جاهز. أنشئ مساحة عمل، وادعُ فريقك، ودع الذكاء الاصطناعي يساعدك في التخطيط والمراجعة والإطلاق.',
        'إذا لم تُنشئ هذا الحساب، يمكنك تجاهل هذا البريد.',
      ],
      ctaLabel: 'افتح لوحة التحكم',
    },
  },
  verification: {
    en: {
      subject: `Verify your ${APP} email`,
      heading: 'Verify your email address',
      paragraphs: [
        'Hi {name}, confirm this email address to activate your {appName} account.',
        'Your verification code is: {code}',
        'This link and code expire in {expiresIn}. If you did not sign up, ignore this email.',
      ],
      ctaLabel: 'Verify email',
    },
    ar: {
      subject: `تأكيد بريدك في ${APP}`,
      heading: 'أكّد عنوان بريدك الإلكتروني',
      paragraphs: [
        'مرحباً {name}، أكّد عنوان البريد هذا لتفعيل حسابك في {appName}.',
        'رمز التأكيد الخاص بك هو: {code}',
        'ينتهي هذا الرابط والرمز خلال {expiresIn}. إذا لم تسجّل، تجاهل هذا البريد.',
      ],
      ctaLabel: 'تأكيد البريد',
    },
  },
  reset: {
    en: {
      subject: `Reset your ${APP} password`,
      heading: 'Reset your password',
      paragraphs: [
        'Hi {name}, we received a request to reset your {appName} password.',
        'This link expires in {expiresIn} and can be used once. If you did not request this, ignore this email — your password stays unchanged.',
      ],
      ctaLabel: 'Reset password',
    },
    ar: {
      subject: `إعادة تعيين كلمة مرور ${APP}`,
      heading: 'إعادة تعيين كلمة المرور',
      paragraphs: [
        'مرحباً {name}، تلقّينا طلباً لإعادة تعيين كلمة مرورك في {appName}.',
        'ينتهي هذا الرابط خلال {expiresIn} ويمكن استخدامه مرة واحدة. إذا لم تطلب ذلك، تجاهل هذا البريد — لن تتغيّر كلمة مرورك.',
      ],
      ctaLabel: 'إعادة تعيين كلمة المرور',
    },
  },
  invitation: {
    en: {
      subject: '{inviterName} invited you to {workspaceName} on {appName}',
      heading: 'You are invited to {workspaceName}',
      paragraphs: [
        '{inviterName} invited you to join the {workspaceName} workspace on {appName} as {role}.',
        'This invitation expires in {expiresIn}.',
      ],
      ctaLabel: 'Accept invitation',
    },
    ar: {
      subject: 'دعاك {inviterName} إلى {workspaceName} على {appName}',
      heading: 'أنت مدعو إلى {workspaceName}',
      paragraphs: [
        'دعاك {inviterName} للانضمام إلى مساحة عمل {workspaceName} على {appName} بدور {role}.',
        'تنتهي هذه الدعوة خلال {expiresIn}.',
      ],
      ctaLabel: 'قبول الدعوة',
    },
  },
  'task-assigned': {
    en: {
      subject: 'Task assigned: {taskTitle}',
      heading: 'A task was assigned to you',
      paragraphs: [
        'Hi {name}, {assignerName} assigned you “{taskTitle}” in project {projectName}.',
        'Due: {dueDate}',
      ],
      ctaLabel: 'View task',
    },
    ar: {
      subject: 'مهمة مُسندة إليك: {taskTitle}',
      heading: 'أُسندت إليك مهمة',
      paragraphs: [
        'مرحباً {name}، أسند إليك {assignerName} مهمة «{taskTitle}» في مشروع {projectName}.',
        'تاريخ الاستحقاق: {dueDate}',
      ],
      ctaLabel: 'عرض المهمة',
    },
  },
  'security-alert': {
    en: {
      subject: 'Security alert for your {appName} account',
      heading: 'Security alert',
      paragraphs: [
        'Hi {name}, we detected the following activity on your account: {alertTitle}.',
        '{alertDetails}',
        'If this was not you, change your password immediately and review your active sessions.',
      ],
      ctaLabel: 'Review account security',
    },
    ar: {
      subject: 'تنبيه أمني لحسابك في {appName}',
      heading: 'تنبيه أمني',
      paragraphs: [
        'مرحباً {name}، رصدنا النشاط التالي على حسابك: {alertTitle}.',
        '{alertDetails}',
        'إذا لم يكن هذا أنت، غيّر كلمة مرورك فوراً وراجع جلساتك النشطة.',
      ],
      ctaLabel: 'مراجعة أمان الحساب',
    },
  },
  'project-update': {
    en: {
      subject: 'Project update: {projectName}',
      heading: 'Update in {projectName}',
      paragraphs: ['Hi {name}, there is new activity in {projectName}:', '{updateSummary}'],
      ctaLabel: 'View project',
    },
    ar: {
      subject: 'تحديث مشروع: {projectName}',
      heading: 'تحديث في {projectName}',
      paragraphs: ['مرحباً {name}، يوجد نشاط جديد في {projectName}:', '{updateSummary}'],
      ctaLabel: 'عرض المشروع',
    },
  },
  invoice: {
    en: {
      subject: 'Invoice {invoiceNumber} from {appName}',
      heading: 'Invoice {invoiceNumber}',
      paragraphs: [
        'Hi {name}, invoice {invoiceNumber} for {amount} {currency} is ready.',
        'Due date: {dueDate}. Status: {status}.',
      ],
      ctaLabel: 'View invoice',
    },
    ar: {
      subject: 'فاتورة {invoiceNumber} من {appName}',
      heading: 'فاتورة {invoiceNumber}',
      paragraphs: [
        'مرحباً {name}، الفاتورة {invoiceNumber} بمبلغ {amount} {currency} جاهزة.',
        'تاريخ الاستحقاق: {dueDate}. الحالة: {status}.',
      ],
      ctaLabel: 'عرض الفاتورة',
    },
  },
  subscription: {
    en: {
      subject: 'Your {appName} subscription: {planName}',
      heading: 'Subscription update',
      paragraphs: [
        'Hi {name}, your workspace {workspaceName} is on the {planName} plan.',
        'Status: {status}. Next renewal: {renewalDate}. Amount: {amount} {currency}.',
      ],
      ctaLabel: 'Manage subscription',
    },
    ar: {
      subject: 'اشتراكك في {appName}: {planName}',
      heading: 'تحديث الاشتراك',
      paragraphs: [
        'مرحباً {name}، مساحة عملك {workspaceName} على خطة {planName}.',
        'الحالة: {status}. التجديد القادم: {renewalDate}. المبلغ: {amount} {currency}.',
      ],
      ctaLabel: 'إدارة الاشتراك',
    },
  },
};

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fill(template: string, data: EmailTemplateData): string {
  return template.replace(/\{(\w+)\}/g, (_m, key: string) => {
    const v = data[key];
    return v === undefined || v === null ? '' : String(v);
  });
}

/** Only http(s) CTA URLs are rendered; anything else (javascript:, data:) is dropped. */
function safeUrl(raw: string | number | undefined): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

export function renderEmailTemplate(
  kind: EmailTemplateKind,
  locale: EmailLocale,
  data: EmailTemplateData = {},
): RenderedEmail {
  const copy = COPY[kind]?.[locale];
  if (!copy) throw new Error(`unknown email template: ${kind}/${locale}`);
  const vars: EmailTemplateData = { appName: APP, expiresIn: locale === 'ar' ? 'ساعة واحدة' : '1 hour', ...data };
  const subject = fill(copy.subject, vars).replace(/\s+/g, ' ').trim();
  const heading = fill(copy.heading, vars);
  const paragraphs = copy.paragraphs.map((p) => fill(p, vars).trim()).filter(Boolean);
  const url = safeUrl(vars[copy.ctaUrlKey ?? 'actionUrl']);

  const textLines = [heading, '', ...paragraphs];
  if (url && copy.ctaLabel) textLines.push('', `${copy.ctaLabel}: ${url}`);
  textLines.push('', `— ${String(vars.appName)}`);
  const text = textLines.join('\n');

  const dir = locale === 'ar' ? 'rtl' : 'ltr';
  const align = locale === 'ar' ? 'right' : 'left';
  const font = locale === 'ar' ? "'IBM Plex Sans Arabic', Arial, sans-serif" : 'Inter, Arial, sans-serif';
  const cta = url && copy.ctaLabel
    ? `<p style="margin:24px 0"><a href="${escapeHtml(url)}" style="background:#7025D9;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:8px;display:inline-block;font-weight:600">${escapeHtml(copy.ctaLabel)}</a></p>`
    : '';
  const html = [
    `<!doctype html><html lang="${locale}" dir="${dir}"><head><meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>`,
    `<body style="margin:0;background:#0B0F19;font-family:${font}">`,
    `<div dir="${dir}" style="max-width:560px;margin:0 auto;padding:32px 20px;text-align:${align}">`,
    `<div style="background:#111827;border:1px solid #101B3D;border-radius:16px;padding:32px 28px;color:#E5E7EB">`,
    `<p style="margin:0 0 20px;color:#B98AFF;font-weight:700;font-size:18px">${escapeHtml(String(vars.appName))}</p>`,
    `<h1 style="margin:0 0 16px;font-size:22px;color:#ffffff">${escapeHtml(heading)}</h1>`,
    ...paragraphs.map((p) => `<p style="margin:0 0 14px;line-height:1.7;font-size:15px">${escapeHtml(p)}</p>`),
    cta,
    `<p style="margin:28px 0 0;color:#9CA3AF;font-size:12px;line-height:1.6">${escapeHtml(
      locale === 'ar'
        ? 'هذا بريد آلي من DevPilot AI — لا ترد على هذه الرسالة.'
        : 'This is an automated email from DevPilot AI — please do not reply.',
    )}</p>`,
    `</div></div></body></html>`,
  ].join('');

  return { subject, text, html };
}
