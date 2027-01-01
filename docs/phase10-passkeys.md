# Phase 10 — Passkeys/WebAuthn + personal data export (worker W6)

Date: 2027-01-01. Ownership: `apps/api/src/controllers/auth.controller.ts`,
auth parts of `apps/api/src/devpilot.service.ts`, new
`apps/api/src/passkeys.ts`, passkey/export additions in
`apps/api/src/store.ts` + `apps/api/src/prisma-store.ts`,
`apps/api/test/phase10-passkeys.test.mjs`, this file. The 501 is gone.
Contract: `docs/phase10-web-mobile.md` (W3 UI), models:
`docs/phase10-schema.md` §3 (W5). No new dependency — verification is
`node:crypto` plus a minimal CBOR decoder in `passkeys.ts`.

## Endpoints (base `/api/v1`)

| Endpoint | Auth | Behaviour |
|---|---|---|
| `GET /auth/passkeys/status` | — | `{ implemented: true, configured, status: 'available' \| 'not_configured', rpId?, detail }` |
| `POST /auth/passkeys/options` `{ name? }` | Bearer | `{ options: PublicKeyCredentialCreationOptionsJSON }` |
| `POST /auth/passkeys/register/options` | Bearer | Legacy Phase 9 path, alias of the above |
| `POST /auth/passkeys/verify` `{ name?, credential }` | Bearer | `{ passkey }` metadata only |
| `GET /auth/passkeys` | Bearer | `{ passkeys: [{ id, name, credentialId, transports, deviceType, backedUp, backupEligible, aaguid, publicKeyAlgorithm, createdAt, lastUsedAt }] }` |
| `DELETE /auth/passkeys/:id` | Bearer | Revoke own passkey; another user's id is 404 |
| `POST /auth/passkeys/login/options` `{ email? }` | — | `{ options: PublicKeyCredentialRequestOptionsJSON }` |
| `POST /auth/passkeys/login/verify` `{ credential }` | — | `{ user, token, csrfToken, sessionId }` + cookies for web clients, `refreshToken` in body for bearer clients — identical shaping to password login |
| `GET /auth/me/export` | Bearer | Personal data JSON document (below) |

`GET /auth/mfa/status` now reports
`passkeys: { implemented: true, status, count }`.

## Verification rules (all enforced, all tested)

- **Algorithms/attestation:** ES256 (-7, P-256) and RS256 (-257, ≥2048-bit)
  only; attestation format `none` only (what platform passkeys return when
  the RP requests `attestation: 'none'`, which our options do). Packed /
  fido-u2f / android-key / apple / tpm attestation and EdDSA/ES384 are
  rejected with `passkey_unsupported`, never silently accepted. A hardware
  key that insists on packed attestation therefore cannot register yet —
  that is a deliberate, explicit limit, not a silent gap.
- **Challenges:** 32 random bytes, 5-minute TTL, stored in
  `WebAuthnChallenge`, bound to user + purpose (`registration` /
  `authentication`; discoverable login challenges are unbound). Consumption
  is atomic single-use — one Prisma `UPDATE … WHERE usedAt IS NULL AND
  expiresAt > now() AND purpose/user match` (check-and-set in-memory) —
  and happens **before** signature verification, so a failed attempt burns
  the challenge. Replay, expiry, wrong user and wrong purpose all return
  `400 passkey_challenge_invalid`. Expired rows are pruned opportunistically
  on each options call.
- **Origin / RP ID:** `clientDataJSON` type, challenge and origin are
  checked against config; `crossOrigin: true` is rejected;
  `authenticatorData.rpIdHash` must equal SHA-256 of the configured RP ID.
  Config is env: `WEBAUTHN_RP_ID` (bare host), `WEBAUTHN_ORIGIN`
  (comma-separated origins allowed), optional `WEBAUTHN_RP_NAME`.
  **Production refuses with `503 passkeys_not_configured`** unless both are
  set, the RP ID is a suffix of every origin host, and origins are https.
  Development defaults: RP `localhost`, origins `http://localhost:3000` and
  `http://127.0.0.1:3000`. (`.env.example` is outside W6 ownership — the
  operator docs wave should add these two variables there.)
- **User verification required:** options request
  `userVerification: 'required'` and both ceremonies reject a missing UV
  flag. A passkey login is therefore possession + biometric/PIN and does
  not take a separate TOTP step (unlike OAuth, which still does). Account
  lockout still applies to passkey login.
- **Counter / clone detection:** a non-zero signature counter must strictly
  increase; the stored counter is updated compare-and-swap, so a cloned or
  replayed assertion racing the legitimate one loses. Counter `0`
  (authenticator without counters, common for synced passkeys) is accepted
  and recorded.
- **Registration:** attested credential id must match the claimed id;
  `credentialId` is globally unique (409 on re-registering the same
  passkey, including under another account — the existence check is a
  narrow system-lane lookup, RLS would hide the other row); max 20 passkeys
  per account; `excludeCredentials` lists existing ones; name ≤ 80 chars,
  default `Passkey`. Stored: base64url credentialId + SPKI-DER public key,
  counter, transports (allowlisted), aaguid, deviceType
  (`multiDevice` when backup-eligible), backedUp/backupEligible, algorithm.
  The public key is never serialized to clients.
- **Login:** email narrows `allowCredentials`; unknown/absent email returns
  the same shape with empty `allowCredentials` and an unbound challenge
  (no account enumeration). `userHandle`, when present, must match the
  credential owner. Unknown/revoked credential → `401
  passkey_not_recognized`. Verify attempts are rate-limited per IP +
  credential. Successful login goes through the same `completeLogin` path
  as password login (login history reason `passkey`, suspicious-login
  detection, session issuance, cookie/bearer shaping).
- **RLS lanes:** registration/list/delete run under the caller's
  `{ userId }` context (personal-table policy); pre-auth login options/
  verify run on the explicit system lane like password login, gated by the
  signature itself. Account deletion erases credentials + challenges in
  both stores.
- **Audit:** `auth.passkey_registered`, `auth.passkey_revoked`,
  `auth.passkey_login`, `auth.passkey_login_failed` (with error code),
  `auth.data_exported` (with section counts). No credential material in
  metadata.

## Data export (`GET /auth/me/export`)

Plain authenticated GET per the W3 contract — **no password re-entry**;
the access token is the gate and every export is audit-logged and
rate-limited. Sections, all scoped to the caller only (personal tables by
`userId`; notifications/AI conversations by binding each membership's
tenant context in turn and filtering to the caller):

`format/version/exportedAt`, `profile`, `memberships` (workspace + role),
`sessions` metadata, `loginHistory`, `passkeys` metadata, `notifications`,
`aiConversations` (with messages), `devices` metadata, `oauthAccounts`,
`security` (email-verified/TOTP flags, recovery codes remaining), and a
`limits` note. Caps are honest and stated in the document: login history
500, notifications 100/workspace, AI conversations 50/workspace × 200
messages. **Never included:** password/TOTP/recovery-code hashes, session
or push tokens, passkey public keys, or any other user's data (tested by
string-scanning the serialized export for the other user's email,
workspace and conversation, and for secret field names/values).

## Verification (actual runs, 2027-01-01)

- `apps/api/test/phase10-passkeys.test.mjs` — **8/8 pass**. The test builds
  a software authenticator on real ES256 and RS256 keys with hand-encoded
  CBOR `attestationObject`/`authenticatorData`: register (×2, multi-passkey,
  excludeCredentials, duplicate 409) → discoverable + email-narrowed login
  (web cookie shape + bearer shape) → replay rejected, wrong origin
  rejected, counter regression rejected → RS256 register/login → revocation
  kills login, foreign delete 404 → challenge of user A unusable by user B
  → export isolation/no-secrets → production config refusal.
- Full suite and typecheck numbers are in the W6 report to the parent
  agent (parallel workers were editing neighbouring files during this
  wave, so the numbers are quoted from the final run, not copied here).

## Limits — what this does NOT prove

- **No real browser or device ceremony was run.** There is no browser,
  phone, or hardware key in this environment; the WebAuthn client side is
  W3's contract-built UI, and the server math is proven against a software
  authenticator that follows the same wire format. A real passkey
  registration/login on the deployed origin (iCloud Keychain / Google
  Password Manager / Windows Hello) still needs to be exercised once
  `WEBAUTHN_RP_ID`/`WEBAUTHN_ORIGIN` are set for a real domain — RP ID
  binding means localhost evidence does not transfer.
- **Prisma path is code-reviewed, not run against Postgres here** (no
  pgvector-enabled Postgres in this environment; in-memory store carried
  the tests). The atomic consume/CAS are single `updateMany` statements;
  they should be re-verified in the Wave 3 Postgres run.
- Attestation `none` only (see above); no EdDSA; mobile passkeys remain
  unimplemented (native module/EAS build, per W3) and are not claimed.
