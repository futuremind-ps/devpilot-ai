/**
 * Phase 10 — WebAuthn (passkey) browser helpers.
 *
 * Server contract (built in the next wave; see docs/phase10-web-mobile.md):
 *   POST /auth/passkeys/options        { name? }            -> { options }
 *   POST /auth/passkeys/verify         { name?, credential }-> { passkey }
 *   GET  /auth/passkeys                                     -> { passkeys }
 *   DELETE /auth/passkeys/:id
 *   POST /auth/passkeys/login/options  { email? }           -> { options }
 *   POST /auth/passkeys/login/verify   { credential }       -> { user, token, csrfToken, sessionId }
 * `options` is a PublicKeyCredential{Creation,Request}OptionsJSON object
 * (base64url strings, SimpleWebAuthn-style); a bare options object or a
 * { publicKey } wrapper is also accepted defensively. `credential` is the
 * matching Registration/AuthenticationResponseJSON (base64url fields).
 * Until the endpoints exist they answer 404/501/503 and the UI shows an
 * explicit not-configured state — never a fake success.
 */

export function passkeysSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'PublicKeyCredential' in window &&
    !!navigator.credentials &&
    typeof navigator.credentials.create === 'function' &&
    typeof navigator.credentials.get === 'function'
  );
}

function b64urlToBuffer(value: string): ArrayBuffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function bufferToB64url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

type Json = Record<string, unknown>;

/** Unwrap { options } / { publicKey } / bare options payloads. */
function unwrapOptions(payload: unknown): Json {
  const root = (payload ?? {}) as Json;
  const inner = (root.options ?? root.publicKey ?? root) as Json;
  return inner;
}

function credentialDescriptors(list: unknown): PublicKeyCredentialDescriptor[] | undefined {
  if (!Array.isArray(list)) return undefined;
  return list.map((entry) => {
    const e = (entry ?? {}) as Json;
    return {
      id: b64urlToBuffer(String(e.id ?? '')),
      type: 'public-key' as const,
      ...(Array.isArray(e.transports)
        ? { transports: e.transports as AuthenticatorTransport[] }
        : {}),
    };
  });
}

/** Convert CreationOptionsJSON (base64url) to the binary form WebAuthn wants. */
export function toCreationOptions(payload: unknown): PublicKeyCredentialCreationOptions {
  const o = unwrapOptions(payload);
  const user = (o.user ?? {}) as Json;
  return {
    ...(o as unknown as PublicKeyCredentialCreationOptions),
    challenge: b64urlToBuffer(String(o.challenge ?? '')),
    user: {
      ...(user as unknown as PublicKeyCredentialUserEntity),
      id: b64urlToBuffer(String(user.id ?? '')),
    },
    excludeCredentials: credentialDescriptors(o.excludeCredentials),
  };
}

/** Convert RequestOptionsJSON (base64url) to the binary form WebAuthn wants. */
export function toRequestOptions(payload: unknown): PublicKeyCredentialRequestOptions {
  const o = unwrapOptions(payload);
  return {
    ...(o as unknown as PublicKeyCredentialRequestOptions),
    challenge: b64urlToBuffer(String(o.challenge ?? '')),
    allowCredentials: credentialDescriptors(o.allowCredentials),
  };
}

export interface SerializedCredential {
  id: string;
  rawId: string;
  type: string;
  authenticatorAttachment?: string | null;
  clientExtensionResults: AuthenticationExtensionsClientOutputs;
  response: Record<string, unknown>;
}

/** Serialize a credential to Registration/AuthenticationResponseJSON shape. */
export function serializeCredential(credential: PublicKeyCredential): SerializedCredential {
  const response = credential.response as AuthenticatorAttestationResponse & AuthenticatorAssertionResponse;
  const out: Record<string, unknown> = {
    clientDataJSON: bufferToB64url(response.clientDataJSON),
  };
  if (response.attestationObject) out.attestationObject = bufferToB64url(response.attestationObject);
  if (typeof response.getTransports === 'function') out.transports = response.getTransports();
  if (response.authenticatorData) out.authenticatorData = bufferToB64url(response.authenticatorData);
  if (response.signature) out.signature = bufferToB64url(response.signature);
  if (response.userHandle) out.userHandle = bufferToB64url(response.userHandle);
  return {
    id: credential.id,
    rawId: bufferToB64url(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment ?? null,
    clientExtensionResults: credential.getClientExtensionResults(),
    response: out,
  };
}

/** True for user-cancelled / timed-out / no-credential WebAuthn failures. */
export function isPasskeyCancelled(err: unknown): boolean {
  return err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'AbortError');
}

export function isPasskeyUnsupportedError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'NotSupportedError';
}
