import { getRequestConfig } from 'next-intl/server';
import ar from '../messages/ar.json';

/**
 * Server-side default for prerendering. The client LocaleProvider
 * (lib/i18n.tsx) owns the actual ar/en switching and passes explicit
 * locale + messages to NextIntlClientProvider, overriding this default.
 */
export default getRequestConfig(async () => ({
  locale: 'ar',
  messages: ar,
  timeZone: 'Asia/Jerusalem',
}));
