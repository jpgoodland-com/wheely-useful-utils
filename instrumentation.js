/**
 * Next.js 16 server instrumentation hook.
 *
 * - `register()` runs once when the Node.js server starts (before requests are
 *   accepted) and subscribes to Node's HTTP diagnostics channels so every
 *   completed request logs its true status, durationMs, and sanitized traceId.
 * - `onRequestError()` catches unhandled Next.js / RSC / Route Handler / Proxy
 *   errors and routes them through `logError('unhandled_request_error', ...)`
 *   with query strings stripped and `x-amzn-trace-id` sanitized.
 */
import { logError } from '@/lib/errorLog'
import { extractTraceId, redactLogText, sanitizeMethod, sanitizePath } from '@/lib/logSanitize'

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { installHttpRequestLogger } = await import('@/lib/requestLog')
    installHttpRequestLogger()
  }
}

export function onRequestError(error, request, context) {
  const fields = {
    method: sanitizeMethod(request?.method),
    path: sanitizePath(request?.path),
  }

  const traceId = extractTraceId(request?.headers)
  if (traceId) fields.traceId = traceId

  if (typeof context?.routePath === 'string' && context.routePath.length > 0) {
    fields.routePath = sanitizePath(context.routePath)
  }

  if (typeof context?.routeType === 'string' && context.routeType.length > 0) {
    fields.routeType = context.routeType.slice(0, 32)
  }

  if (error && typeof error === 'object' && typeof error.digest === 'string' && error.digest.length > 0) {
    fields.digest = redactLogText(error.digest, 128)
  }

  logError('unhandled_request_error', error, fields)
}
