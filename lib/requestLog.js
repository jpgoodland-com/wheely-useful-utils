/**
 * Structured per-request logging.
 *
 * Emits one JSON line per completed HTTP request on stdout (`console.info`)
 * using a strict field allowlist:
 *   level ("info"), type ("request"), at, method, path,
 *   plus traceId / status / durationMs only when actually present/measured.
 *
 * Metric-filter guardrails (terraform/monitoring.tf):
 *  - Always `level: "info"`, never `"error"` (prevents double-counting AppErrors).
 *  - Never includes `securityEvent` (preserves 1:1 security metric filter map).
 *  - Always includes `level` (keeps paths containing "error" out of the
 *    `Unstructured error lines` dashboard widget).
 *  - Skips `GET /api/health` (ALB health checks).
 *
 * Hook point: `instrumentation.js` `register()` calls `installHttpRequestLogger()`
 * once at Node server startup, subscribing to Node's built-in
 * `http.server.request.start` and `http.server.response.finish` diagnostics
 * channels.
 */
import diagnosticsChannel from 'node:diagnostics_channel'
import { extractTraceId, sanitizeMethod, sanitizePath, sanitizeTraceId } from './logSanitize.js'
import { enterTraceId } from './traceContext.js'

const HEALTH_CHECK_PATH = '/api/health'
const LOGGER_STATE_SYMBOL = Symbol.for('wheel-app.httpRequestLogger')

export function shouldSkipRequestLog(method, path) {
  return method === 'GET' && path === HEALTH_CHECK_PATH
}

/**
 * Construct an allowlist-only request log object. Returns null for skipped
 * requests (e.g. `GET /api/health`).
 */
export function buildRequestLogEntry({ method, path, traceId, status, durationMs, at } = {}) {
  const safeMethod = sanitizeMethod(method)
  const safePath = sanitizePath(path)
  if (shouldSkipRequestLog(safeMethod, safePath)) return null

  const entry = {
    level: 'info',
    type: 'request',
    at: typeof at === 'string' && at.length > 0 ? at : new Date().toISOString(),
    method: safeMethod,
    path: safePath,
  }

  const safeTraceId = sanitizeTraceId(traceId)
  if (safeTraceId) entry.traceId = safeTraceId

  if (Number.isInteger(status) && status >= 100 && status <= 599) {
    entry.status = status
  }

  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
    entry.durationMs = Math.round(durationMs)
  }

  return entry
}

/**
 * Emit one structured JSON request log line to stdout via `console.info`.
 * Returns the logged entry, or null when skipped.
 */
export function logRequest(fields) {
  const entry = buildRequestLogEntry(fields)
  if (!entry) return null
  console.info(JSON.stringify(entry))
  return entry
}

/**
 * Subscribe to Node's HTTP server diagnostics channels to capture true final
 * status and response duration for every request and propagate `x-amzn-trace-id`
 * into AsyncLocalStorage. Idempotent across repeated `register()` calls.
 */
export function installHttpRequestLogger() {
  if (globalThis[LOGGER_STATE_SYMBOL]) {
    return globalThis[LOGGER_STATE_SYMBOL]
  }

  const inFlight = new WeakMap()

  const onRequestStart = (message) => {
    try {
      const req = message?.request
      const traceId = extractTraceId(req?.headers)
      // Always bind traceId (or null) so keep-alive sockets never carry over a
      // previous request's trace ID.
      enterTraceId(traceId)
      if (!req) return

      const method = sanitizeMethod(req.method)
      const path = sanitizePath(req.url)
      if (shouldSkipRequestLog(method, path)) {
        inFlight.set(req, { skip: true })
        return
      }
      inFlight.set(req, {
        startMs: performance.now(),
        method,
        path,
        traceId,
      })
    } catch {
      // Request logging must never break request handling.
    }
  }

  const onResponseFinish = (message) => {
    try {
      const req = message?.request
      const res = message?.response
      const meta = req ? inFlight.get(req) : undefined
      if (req) inFlight.delete(req)
      if (meta?.skip) return

      const method = meta ? meta.method : sanitizeMethod(req?.method)
      const path = meta ? meta.path : sanitizePath(req?.url)
      const traceId = meta ? meta.traceId : extractTraceId(req?.headers)
      const durationMs = meta ? Math.max(0, Math.round(performance.now() - meta.startMs)) : undefined
      const status = typeof res?.statusCode === 'number' ? res.statusCode : undefined

      logRequest({ method, path, traceId, status, durationMs })
    } catch {
      // Request logging must never break response completion.
    }
  }

  diagnosticsChannel.subscribe('http.server.request.start', onRequestStart)
  diagnosticsChannel.subscribe('http.server.response.finish', onResponseFinish)

  const state = {
    uninstall() {
      diagnosticsChannel.unsubscribe('http.server.request.start', onRequestStart)
      diagnosticsChannel.unsubscribe('http.server.response.finish', onResponseFinish)
      if (globalThis[LOGGER_STATE_SYMBOL] === state) {
        delete globalThis[LOGGER_STATE_SYMBOL]
      }
    },
  }

  globalThis[LOGGER_STATE_SYMBOL] = state
  return state
}

export function uninstallHttpRequestLogger() {
  globalThis[LOGGER_STATE_SYMBOL]?.uninstall()
}
