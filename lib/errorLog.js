/**
 * Structured error log: one JSON line per unexpected
 * server-side failure, on stderr. The `wheel-app-app-errors` metric filter in
 * terraform/monitoring.tf counts `{ $.level = "error" }`, so each failed
 * request adds exactly 1 to AppErrors however long its stack trace is, and
 * unstructured lines (Next.js noise from bot probes, stray "error" text) no
 * longer page.
 *
 * Use this, not console.error, on every 500 path and for best-effort
 * failures you want counted. `event` is a stable snake_case name for the call
 * site. Never pass credentials or anything the user typed in `fields`; the
 * error message is truncated and has emails, Bearer tokens, and secret query
 * parameters redacted, and only the stack frames (no message line) are kept.
 *
 * When a request carries `x-amzn-trace-id` (either via `fields.traceId` or the
 * request AsyncLocalStorage context), the sanitized `traceId` is attached so
 * every error line correlates 1:1 with request and ALB access logs.
 */
import { MAX_ERROR_MESSAGE_LENGTH, redactLogText, sanitizeTraceId } from './logSanitize.js'
import { getTraceId } from './traceContext.js'

const MAX_STACK_FRAMES = 10

function describe(error) {
  if (error === undefined || error === null) return {}
  if (typeof error !== 'object') return { message: redactLogText(error, MAX_ERROR_MESSAGE_LENGTH) }
  const out = {}
  if (typeof error.name === 'string') out.errorName = error.name
  const code = error.code ?? error.$metadata?.httpStatusCode
  if (typeof code === 'string' || typeof code === 'number') out.errorCode = code
  if (error.message !== undefined) out.message = redactLogText(error.message, MAX_ERROR_MESSAGE_LENGTH)
  if (typeof error.stack === 'string') {
    const frames = error.stack
      .split('\n')
      .filter((line) => /^\s+at /.test(line))
      .slice(0, MAX_STACK_FRAMES)
      .map((line) => line.trim())
    if (frames.length) out.stack = frames
  }
  return out
}

export function logError(event, error, fields = {}) {
  const safeFields = fields && typeof fields === 'object' ? { ...fields } : {}
  const hasExplicitTraceId = Object.prototype.hasOwnProperty.call(safeFields, 'traceId')
  const traceId = sanitizeTraceId(hasExplicitTraceId ? safeFields.traceId : getTraceId())

  // Never allow caller fields to spoof reserved keys or bypass traceId sanitization.
  delete safeFields.traceId
  delete safeFields.level
  delete safeFields.event
  delete safeFields.at
  delete safeFields.securityEvent

  const at = new Date().toISOString()
  const base = { level: 'error', event, at }
  if (traceId) base.traceId = traceId

  let line
  try {
    line = JSON.stringify({ ...safeFields, ...describe(error), ...base })
  } catch {
    // Unserialisable fields (e.g. a cycle) must not hide the failure itself.
    line = JSON.stringify(base)
  }
  console.error(line)
}
