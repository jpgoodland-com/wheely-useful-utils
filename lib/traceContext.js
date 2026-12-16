/**
 * Request-scoped trace-ID context backed by Node's AsyncLocalStorage.
 *
 * Stored on `globalThis` via `Symbol.for(...)` so Next.js server bundles
 * (`instrumentation.js`, App Router routes, Server Components, and shared
 * libraries like `lib/errorLog.js`) always read and write the exact same
 * AsyncLocalStorage instance.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { sanitizeTraceId } from './logSanitize.js'

const TRACE_CONTEXT_SYMBOL = Symbol.for('wheel-app.traceContext')

function getStorage() {
  if (!globalThis[TRACE_CONTEXT_SYMBOL]) {
    globalThis[TRACE_CONTEXT_SYMBOL] = new AsyncLocalStorage()
  }
  return globalThis[TRACE_CONTEXT_SYMBOL]
}

/** Current request's sanitized `x-amzn-trace-id`, or null when outside a traced request. */
export function getTraceId() {
  return getStorage().getStore()?.traceId ?? null
}

/**
 * Bind `traceId` (or null) to the current async execution context. Always called
 * at request start so keep-alive sockets never leak a prior request's trace ID.
 */
export function enterTraceId(raw) {
  getStorage().enterWith({ traceId: sanitizeTraceId(raw) })
}

/** Run `fn` inside a scoped AsyncLocalStorage context carrying the sanitized `traceId`. */
export function runWithTraceId(raw, fn) {
  return getStorage().run({ traceId: sanitizeTraceId(raw) }, fn)
}
