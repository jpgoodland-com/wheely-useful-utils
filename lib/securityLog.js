/**
 * Structured security events, one JSON object per line on stderr. CloudWatch
 * metric filters in terraform/monitoring.tf count them by `securityEvent`, so
 * keep the event names in sync. Never log credentials or identifiers typed by
 * the user; the client IP is kept with the logs for up to a year (see the privacy page).
 */
import { sanitizeTraceId } from './logSanitize.js'
import { getTraceId } from './traceContext.js'

export function logSecurityEvent(securityEvent, fields = {}) {
  const safeFields = fields && typeof fields === 'object' ? { ...fields } : {}
  const hasExplicitTraceId = Object.prototype.hasOwnProperty.call(safeFields, 'traceId')
  const traceId = sanitizeTraceId(hasExplicitTraceId ? safeFields.traceId : getTraceId())
  delete safeFields.traceId
  delete safeFields.securityEvent
  delete safeFields.at

  const entry = { ...safeFields, securityEvent, at: new Date().toISOString() }
  if (traceId) entry.traceId = traceId
  console.warn(JSON.stringify(entry))
}
