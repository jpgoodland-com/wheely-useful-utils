/**
 * Shared log sanitization & redaction helpers.
 *
 * Fail-closed rules from the request-logging security review:
 *  - Request paths never include query strings or fragments, strip ASCII
 *    control chars, redact raw and percent-encoded (`%40`) emails, and
 *    truncate to 256 chars.
 *  - Trace IDs come only from `x-amzn-trace-id` (never generated), allow only
 *    `[A-Za-z0-9=;_-]`, and truncate to 128 chars.
 *  - Error messages redact emails (raw and `%40`), Bearer tokens, and
 *    `token=` / `code=` / `secret=` / `password=` / `*_token=` values before
 *    truncation.
 */

export const MAX_PATH_LENGTH = 256
export const MAX_TRACE_ID_LENGTH = 128
export const MAX_METHOD_LENGTH = 16
export const MAX_ERROR_MESSAGE_LENGTH = 300

const CONTROL_CHARS = /[\x00-\x1f\x7f]/g
const TRACE_ID_DISALLOWED = /[^A-Za-z0-9=;_-]/g
const METHOD_DISALLOWED = /[^A-Z]/g

// Disjoint character classes (no overlapping quantifiers) keep email matching
// linear-time under adversarial inputs while catching both raw `@` and `%40`
// (including `%2e`/`%2E` dots).
const EMAIL_PATTERN =
  /(?:[^\s/@"'<>(),;:%?&=\\#]|%(?!40)[0-9A-Fa-f]{2})+(?:@|%40)[^\s/@"'<>(),;:.%?&=\\#]+(?:(?:\.|%2[eE])[^\s/@"'<>(),;:.%?&=\\#]+)+/g

const BEARER_PATTERN = /\bBearer\s+[^\s"'<>(),;]+/gi
const SECRET_PARAM_PATTERN = /\b([a-z0-9_]*_token|token|code|secret|password)=[^\s&"'<>(),;]+/gi

function redactEmailsInSegment(segment) {
  if (!segment.includes('@') && !segment.includes('%40')) return segment
  return segment.replace(EMAIL_PATTERN, '[email]')
}

/**
 * Sanitize a URL or path into a safe pathname for structured logs.
 * Drops query strings and fragments first, strips control chars, redacts raw
 * and percent-encoded emails in path segments, and truncates to 256 chars.
 */
export function sanitizePath(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return '/'

  // Drop query strings and fragments immediately (works even across newlines).
  let pathname = raw.split(/[?#]/, 1)[0]

  // Strip scheme + authority if a full URL was supplied.
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname
    } catch {
      pathname = pathname.replace(/^https?:\/\/[^/]*/i, '') || '/'
    }
  }

  pathname = pathname.replace(CONTROL_CHARS, '')
  if (pathname.length === 0) return '/'

  if (pathname.includes('@') || pathname.includes('%40')) {
    pathname = pathname.split('/').map(redactEmailsInSegment).join('/')
  }

  return pathname.slice(0, MAX_PATH_LENGTH)
}

/**
 * Sanitize an `x-amzn-trace-id` header value. Returns null when absent or
 * empty after stripping disallowed characters (never synthesizes an ID).
 */
export function sanitizeTraceId(raw) {
  if (raw == null) return null
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string') return null
  const cleaned = value.replace(TRACE_ID_DISALLOWED, '').slice(0, MAX_TRACE_ID_LENGTH)
  return cleaned.length > 0 ? cleaned : null
}

/**
 * Extract and sanitize `x-amzn-trace-id` from Web `Headers`, Node
 * `IncomingMessage.headers`, or a plain header map.
 */
export function extractTraceId(headers) {
  if (!headers) return null
  let raw
  if (typeof headers.get === 'function') {
    raw = headers.get('x-amzn-trace-id')
  } else if (typeof headers === 'object') {
    raw = headers['x-amzn-trace-id']
    if (raw === undefined) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'x-amzn-trace-id') {
          raw = headers[key]
          break
        }
      }
    }
  }
  return sanitizeTraceId(raw)
}

/**
 * Allowlist/sanitize an HTTP method to uppercase ASCII letters (max 16 chars).
 */
export function sanitizeMethod(raw) {
  if (typeof raw !== 'string') return 'UNKNOWN'
  const cleaned = raw.toUpperCase().replace(METHOD_DISALLOWED, '').slice(0, MAX_METHOD_LENGTH)
  return cleaned.length > 0 ? cleaned : 'UNKNOWN'
}

/**
 * Redact emails (raw and `%40`), Bearer tokens, and secret query/key=value
 * parameters from free-form log text, then truncate to `maxLength`.
 */
export function redactLogText(text, maxLength = MAX_ERROR_MESSAGE_LENGTH) {
  let out = String(text)
  if (out.includes('@') || out.includes('%40')) {
    out = out.replace(EMAIL_PATTERN, '[email]')
  }
  out = out.replace(BEARER_PATTERN, 'Bearer [redacted]')
  out = out.replace(SECRET_PARAM_PATTERN, '$1=[redacted]')
  return out.slice(0, maxLength)
}
