# DevPilot AI — لقطات فعلية من التشغيل المحلي

لقطات حقيقية من النظام المشغّل محلياً (Chrome for Testing عبر Playwright، viewport ‏1600×1000 @2x للويب، 420×900 @2x لـExpo Web)، بتاريخ 2027-01-01. لا صور مولّدة.

## الوصول المحلي
- الويب: http://localhost:3000
- لوحة التحكم: http://localhost:3000/dashboard
- إدارة المنصة: http://localhost:3000/admin
- API: http://localhost:4000/api/v1/health و /api/v1/ready
- Expo Web (بديل موبايل موثق، ليس جهازاً): http://localhost:8081
- PostgreSQL مضمّن محلي: localhost:55432 (قاعدة devpilot)

## الحساب التجريبي المحلي
- البريد: demo@futuremind.ps
- كلمة المرور: local demo credentials are set at run time and are not published (بيانات الدخول المحلية تُضبط عند التشغيل ولا تُنشر).
- الدور: مالك مساحة FutureMind Demo + Platform Admin محلياً (PLATFORM_ADMIN_EMAILS)
- البيانات: 3 مشاريع، 8 مهام، Sprint، Milestone، عميل CRM + Lead، فاتورة INV-2027-0001، قناة #general برسالتين، Monitor، مستند معرفة، فحص أمني.

## ملاحظات صادقة
- الويب داكن الهوية فقط حالياً؛ لا مفتاح مظهر فاتح في التطبيق، فكل لقطات الويب `-dark`، بالعربية والإنجليزية.
- Android/iOS: تعذّر فعلياً في بيئة Linux (لا SDK/emulator/Xcode) — انظر README داخل مجلديهما. `expo-web/` بديل موثق.
- pgvector غير متوفر في PostgreSQL المضمّن المحلي: طُبّقت كل migrations عداه، مع أعمدة/جدول بديل محلي حتى تعمل قاعدة المعرفة؛ البحث المتجهي الحقيقي يحتاج صورة Postgres بدعم pgvector.
- Redis غير مشغّل محلياً (لا redis-server)؛ API يعمل بدونه في وضع التطوير.

## إيقاف/إعادة تشغيل
الخدمات تعمل بـnohup؛ سكريبت البدء والسجلات وملفات PID في `~/workspace/.devpilot-run/` (start.sh، logs/). للإيقاف: kill $(cat ~/workspace/.devpilot-run/api.pid ~/workspace/.devpilot-run/web.pid) وإيقاف عملية pg.mjs وexpo.

## فهرس الصور (73)
- `admin/admin-ar-dark.png`
- `admin/admin-en-dark.png`
- `admin/admin-scroll2-ar-dark.png`
- `admin/admin-scroll2-en-dark.png`
- `admin/admin-scroll3-en-dark.png`
- `expo-web/expo-web-dashboard-ar.png`
- `expo-web/expo-web-login-ar.png`
- `web/ai-ar-dark.png`
- `web/ai-en-dark.png`
- `web/automation-ar-dark.png`
- `web/automation-en-dark.png`
- `web/billing-ar-dark.png`
- `web/billing-en-dark.png`
- `web/chat-ar-dark.png`
- `web/chat-en-dark.png`
- `web/crm-ar-dark.png`
- `web/crm-en-dark.png`
- `web/dashboard-ar-dark.png`
- `web/dashboard-en-dark.png`
- `web/dashboard-scroll01-ar-dark.png`
- `web/dashboard-scroll01-en-dark.png`
- `web/dashboard-scroll02-ar-dark.png`
- `web/dashboard-scroll02-en-dark.png`
- `web/dashboard-scroll03-ar-dark.png`
- `web/dashboard-scroll03-en-dark.png`
- `web/dashboard-scroll04-ar-dark.png`
- `web/dashboard-scroll04-en-dark.png`
- `web/dashboard-scroll05-ar-dark.png`
- `web/dashboard-scroll05-en-dark.png`
- `web/dashboard-scroll06-ar-dark.png`
- `web/dashboard-scroll06-en-dark.png`
- `web/dashboard-scroll07-ar-dark.png`
- `web/dashboard-scroll07-en-dark.png`
- `web/dashboard-scroll08-ar-dark.png`
- `web/dashboard-scroll08-en-dark.png`
- `web/dashboard-scroll09-ar-dark.png`
- `web/dashboard-scroll09-en-dark.png`
- `web/dashboard-scroll10-ar-dark.png`
- `web/dashboard-scroll10-en-dark.png`
- `web/dashboard-scroll11-ar-dark.png`
- `web/dashboard-scroll11-en-dark.png`
- `web/dashboard-scroll12-ar-dark.png`
- `web/dashboard-scroll12-en-dark.png`
- `web/faq-ar-dark.png`
- `web/faq-en-dark.png`
- `web/kanban-ar-dark.png`
- `web/kanban-en-dark.png`
- `web/landing-ar-dark.png`
- `web/landing-en-dark.png`
- `web/login-ar-dark.png`
- `web/login-en-dark.png`
- `web/monitoring-ar-dark.png`
- `web/monitoring-en-dark.png`
- `web/pricing-ar-dark.png`
- `web/pricing-en-dark.png`
- `web/projects-ar-dark.png`
- `web/projects-en-dark.png`
- `web/register-ar-dark.png`
- `web/register-en-dark.png`
- `web/reports-ar-dark.png`
- `web/reports-en-dark.png`
- `web/repositories-ar-dark.png`
- `web/repositories-en-dark.png`
- `web/security-ar-dark.png`
- `web/security-en-dark.png`
- `web/security-page-ar-dark.png`
- `web/security-page-en-dark.png`
- `web/settings-ar-dark.png`
- `web/settings-en-dark.png`
- `web/status-ar-dark.png`
- `web/status-en-dark.png`
- `web/summary-ar-dark.png`
- `web/summary-en-dark.png`
