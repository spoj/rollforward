import { isSensitiveKey, REDACTED, redactAuditTarget, scrubFreeTextSecrets } from './redact.ts';

// Match the browser evidence boundary's auth hosts/routes, including low-entropy
// values such as /otp/123456 that the general-purpose audit scrubber cannot spot.
const AUTH_HOST = /^(?:login|signin|sso|auth|idp|sts|adfs|oauth|accounts)\.|(?:^|\.)(?:okta|oktapreview|auth0|onelogin|pingidentity|duosecurity|login\.microsoftonline|login\.live)\.com$/i;
const AUTH_ENTRY = /^(?:login|log-in|signin|sign-in|sign_in|logout|auth|authenticate|authentication|oauth2?|oidc|saml2?|sso|adfs|token|tokenrequest|authorize|callback|mfa|2fa|otp|totp|webauthn|passkey|password|passwd|reset-password|forgot-password|change-password|j_security_check|kmsi)(?:\.(?:do|jsp|html?|xhtml|aspx?|php|cfm|action|cgi|pl))?$/i;
const AUTH_MARKER = /(?:^|[._~ -])(?:auth|login|sign[-_]?in|otp|totp|pin|session|mfa|2fa|token|password|passcode)(?=$|[._~ -]|\d)/i;
const CHALLENGE = /(?:^|[-_.])(?:verify|verification|confirm|challenge|reset|activate|recover|magic(?:-link)?|ticket)(?:$|[-_.]|\d)/i;
const INLINE_CODE = /^(?:otp|totp|pin|mfa|passcode|ticket|magic-link)(?:[-_.~][a-z0-9]+|\d+)$/i;
const ABSOLUTE = /^(?:https?:)?\/\/[^/?#]*/i;
const LINK = /https?:(?:\/{2}|_{2})[^\s"'<>`\\]+|(?<![\w:/])\/[^\s"'<>`\\]+/gi;
const MAX_TEXT = 64 * 1024;

function authPath(path: string, allowEntry: boolean, parameters: boolean) {
  const parts = path.split('/').filter(Boolean);
  return parts.some((part, i) => {
    const base = part.split(';', 1)[0], tail = i + 1 < parts.length;
    const auth = AUTH_ENTRY.test(base) || AUTH_MARKER.test(base) || isSensitiveKey(base.split('.')[0]);
    if ((INLINE_CODE.test(base) && !AUTH_ENTRY.test(base)) ||
        (auth && (!allowEntry || tail || parameters || part !== base || /\d{4,}/.test(base)))) return true;
    return CHALLENGE.test(base) && (tail || parameters || part !== base || /\d{4,}/.test(base));
  });
}

function links(text: string, allowEntry: boolean, nested = true) {
  for (const match of text.matchAll(LINK)) {
    let raw = match[0].replace(/[),.;!?\]}]+$/, '');
    // Old standalone tasks took their label from the first prompt and replaced
    // slashes with underscores to make a folder name. Never undo that on disk.
    if (/^https?:__/i.test(raw)) raw = raw.replaceAll('_', '/');
    const url = URL.parse(raw, 'https://relative.invalid/');
    if (!url) continue;
    if (url.username || url.password) return true;
    const host = url.hostname.replace(/\.+$/, '');
    const query = !!url.search || !!url.hash;
    if ((!allowEntry || query) && (AUTH_HOST.test(host) || AUTH_MARKER.test(host))) return true;
    // Inspect raw separators too: URL parsing could drop a segment after /../.
    const path = raw.replace(ABSOLUTE, '').split(/[?#]/, 1)[0];
    const fragment = url.hash.slice(1);
    if (authPath(path, allowEntry, query) || authPath(url.pathname, allowEntry, query) ||
        (fragment && authPath(fragment.split('?', 1)[0], allowEntry, fragment.includes('?')))) return true;
    // Also check one redirect destination nested in a query or an SPA fragment.
    if (!nested) continue;
    for (const value of url.searchParams.values()) if (links(value, false, false)) return true;
    if (fragment.includes('?')) {
      for (const value of new URLSearchParams(fragment.slice(fragment.indexOf('?') + 1)).values())
        if (links(value, false, false)) return true;
    }
  }
  return false;
}

export function hasCredentialLink(text: string, allowEntry = false): boolean {
  if (!text) return false;
  if (text.length > MAX_TEXT) return true;
  // Inspect at most two layers of common URL/JSON escapes. This is a detector,
  // not a decoder for business evidence; ordinary references stay as written.
  for (let pass = 0; pass < 3; pass++) {
    if (links(text, allowEntry)) return true;
    const decoded = text.replace(/(?:%|\\u00)([0-7][\da-f])|\\\//gi,
      (_, byte: string | undefined) => byte ? String.fromCharCode(parseInt(byte, 16)) : '/');
    if (decoded === text) break;
    text = decoded;
  }
  return false;
}

export function redactEvidenceTarget(raw: string): string {
  const safe = redactAuditTarget(raw);
  return hasCredentialLink(safe) ? REDACTED : safe;
}
export const redactEvidenceLabel = (text: string) => hasCredentialLink(text) ? REDACTED : scrubFreeTextSecrets(text);
