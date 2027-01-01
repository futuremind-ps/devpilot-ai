# Design system — DevPilot AI

Arabic-first, bilingual (ar/en), RTL/LTR. Dark, purple-on-navy identity.

## Color tokens

| Token | Value | Use |
|---|---|---|
| `--brand-600` | `#7025D9` | Primary actions, links, active states |
| `--brand-500` | `#852CF5` | Gradients, hover, highlights |
| `--brand-300` | `#B98AFF` | Accents on dark, focus rings, subtle highlights |
| `--navy-900` | `#0B0F19` | App background (darkest) |
| `--navy-800` | `#101B3D` | Panels, sidebar, hero surfaces |
| `--slate-900` | `#111827` | Cards, elevated surfaces |

Rules: no hard-coded hex in components — reference tokens (CSS variables / Tailwind theme). Brand gradient: `#7025D9 → #852CF5` for primary CTAs and hero accents only, not body text. Text on navy must meet WCAG AA (4.5:1 body, 3:1 large); `#B98AFF` on `#0B0F19` is for accents/large text, verify before using for small text. Semantic colors (success/warning/danger/info) are additions to define in the theme — keep them distinguishable from brand purple, and never encode status by color alone (pair with label/icon).

## Typography

- Latin: **Inter**. Arabic: **IBM Plex Sans Arabic**. Font stack switches by `lang`; numerals and code stay Latin/mono.
- Scale: 12 / 14 / 16 (base) / 18 / 24 / 32 / 48. Line-height ≥1.6 for Arabic body text (diacritics/ascenders need room); avoid letter-spacing on Arabic (breaks letter joining), uppercase transforms only for Latin labels.
- Load via `next/font` with subsets (`latin`, `arabic`), `display: swap`.

## RTL/LTR

- Set `lang` + `dir` on `<html>` from the active locale (`ar` → `rtl`, `en` → `ltr`).
- Use logical properties everywhere: `margin-inline-start/end`, `padding-inline`, `inset-inline-start`, `text-align: start`, Tailwind `ms-/me-/ps-/pe-/start-/end-`. No physical `left/right` in component CSS except truly directional media.
- Mirror directional icons (arrows, chevrons, progress) in RTL; do not mirror logos, clocks, charts' data, or media controls.
- Mixed-direction content (emails, URLs, code, IDs) wrapped with `dir="ltr"` / `<bdi>` to prevent bidi reordering bugs.
- Dates/numbers via `Intl` with the active locale; store UTC, display in user timezone.

## Components & layout

- Spacing on a 4px grid; radius 8–12px cards, 8px controls; borders subtle on navy (`white/10`-style token), shadows restrained.
- Buttons: primary (brand gradient/solid), secondary (outline on navy), ghost, danger. One primary action per view. Visible focus ring (`#B98AFF`, 2px offset) — never remove outlines.
- Forms: label above field, inline errors tied with `aria-describedby`, error text in the user's language, submit disabled only with a reason or while pending (show progress).
- States are mandatory: loading (skeleton/spinner), empty (explain + next action), error (what happened + retry), success feedback. Dashboard cards show real API data or an honest empty state — never fake numbers.
- Responsive: sidebar collapses below `lg`; tables scroll horizontally or become cards on mobile; tap targets ≥44px.

## Voice

Clear, direct, professional Arabic (فصحى مبسطة) and plain English. No machine-translated strings shipped without review; keep a shared glossary for product terms (workspace = مساحة العمل, task = مهمة, project = مشروع).
