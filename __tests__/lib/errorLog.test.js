/**
 * logError writes exactly one JSON line per failure, which the
 * `{ $.level = "error" }` metric filter counts once, and keeps user data and
 * error internals out of the log.
 */
const fs = require('fs')
const path = require('path')
const { logError } = require('@/lib/errorLog')
const { runWithTraceId } = require('@/lib/traceContext')

const ROOT = path.resolve(__dirname, '../..')

describe('logError', () => {
  let spy
  beforeEach(() => {
    spy = jest.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => spy.mockRestore())

  const logged = () => {
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]).toHaveLength(1)
    const [line] = spy.mock.calls[0]
    expect(typeof line).toBe('string')
    return line
  }

  it('writes one single-line JSON entry with level, event, error name and timestamp', () => {
    logError('login_failed', new TypeError('boom'))
    const line = logged()
    expect(line).not.toContain('\n')
    const entry = JSON.parse(line)
    expect(entry).toMatchObject({ level: 'error', event: 'login_failed', errorName: 'TypeError', message: 'boom' })
    expect(new Date(entry.at).toISOString()).toBe(entry.at)
  })

  it('keeps a long stack trace on one line, as frames only (no message line)', () => {
    const err = new Error('first line\nsecond line')
    err.stack = `Error: first line\nsecond line\n${Array.from({ length: 30 }, (_, i) => `    at fn${i} (/app/x.js:${i}:1)`).join('\n')}`
    logError('x_failed', err)
    const line = logged()
    expect(line).not.toContain('\n')
    const { stack } = JSON.parse(line)
    expect(stack).toHaveLength(10)
    expect(stack[0]).toBe('at fn0 (/app/x.js:0:1)')
    expect(stack.join(' ')).not.toContain('first line')
  })

  it('records AWS SDK and Node error codes', () => {
    logError('a_failed', Object.assign(new Error('denied'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 400 } }))
    expect(JSON.parse(logged())).toMatchObject({ errorName: 'AccessDeniedException', errorCode: 400 })
    spy.mockClear()
    logError('b_failed', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))
    expect(JSON.parse(logged())).toMatchObject({ errorCode: 'ECONNREFUSED' })
  })

  it('redacts email addresses and truncates the message', () => {
    logError('signup_failed', new Error(`User alice.smith+x@example.co.uk exists ${'y'.repeat(1000)}`))
    const { message } = JSON.parse(logged())
    expect(message).not.toContain('example.co.uk')
    expect(message).toContain('[email]')
    expect(message.length).toBeLessThanOrEqual(300)
  })

  it('never logs other properties of the error object', () => {
    logError('oauth_callback_failed', Object.assign(new Error('bad'), { response: { body: 'access_token=secret' }, config: { headers: { Authorization: 'Bearer secret' } } }))
    expect(logged()).not.toContain('secret')
  })

  it('accepts extra fields but never lets them override level, event, at, or inject securityEvent', () => {
    logError('route_failed', new Error('x'), {
      route: 'Create team',
      level: 'info',
      event: 'spoofed',
      at: '1970-01-01T00:00:00.000Z',
      securityEvent: 'login_failed',
    })
    const entry = JSON.parse(logged())
    expect(entry).toMatchObject({ level: 'error', event: 'route_failed', route: 'Create team' })
    expect(entry.at).not.toBe('1970-01-01T00:00:00.000Z')
    expect(entry.securityEvent).toBeUndefined()
  })

  it('redacts token=, code=, secret=, password=, *_token=, Bearer tokens, and %40 emails in error messages', () => {
    const msg =
      'Callback failed for alice%40example.com: ' +
      'https://app.example/cb?code=oauth-code-1&token=tok-2&secret=sec-3&password=pw-4' +
      '&access_token=at-5&refresh_token=rt-6&id_token=id-7&invite_token=inv-8 ' +
      'Authorization: Bearer eyJhbGciOi.payload.sig'
    logError('oauth_failed', new Error(msg))
    const line = logged()
    const { message } = JSON.parse(line)
    for (const leaked of [
      'alice',
      'example.com',
      'oauth-code-1',
      'tok-2',
      'sec-3',
      'pw-4',
      'at-5',
      'rt-6',
      'id-7',
      'inv-8',
      'eyJhbGciOi',
    ]) {
      expect(line).not.toContain(leaked)
    }
    expect(message).toContain('[email]')
    expect(message).toContain('code=[redacted]')
    expect(message).toContain('token=[redacted]')
    expect(message).toContain('secret=[redacted]')
    expect(message).toContain('password=[redacted]')
    expect(message).toContain('access_token=[redacted]')
    expect(message).toContain('refresh_token=[redacted]')
    expect(message).toContain('id_token=[redacted]')
    expect(message).toContain('invite_token=[redacted]')
    expect(message).toContain('Bearer [redacted]')
  })

  it('attaches sanitized traceId from AsyncLocalStorage or explicit fields and omits invalid traceIds', () => {
    const validTrace = 'Root=1-67890abc-1234567890abcdef12345678'

    runWithTraceId(validTrace, () => {
      logError('als_failed', new Error('boom'))
    })
    expect(JSON.parse(logged())).toMatchObject({ level: 'error', event: 'als_failed', traceId: validTrace })

    spy.mockClear()
    logError('explicit_failed', new Error('boom'), { traceId: 'Root=1-abc"\r\n{"x":1}' })
    const sanitized = JSON.parse(logged())
    expect(sanitized.traceId).toBe('Root=1-abcx1')

    spy.mockClear()
    logError('invalid_trace_failed', new Error('boom'), { traceId: '""\r\n' })
    expect(JSON.parse(logged()).traceId).toBeUndefined()

    spy.mockClear()
    const cyclic = {}
    cyclic.self = cyclic
    runWithTraceId(validTrace, () => {
      logError('cyclic_traced', new Error('boom'), { cyclic })
    })
    expect(JSON.parse(logged())).toMatchObject({ level: 'error', event: 'cyclic_traced', traceId: validTrace })
  })

  it('handles thrown non-errors and a missing error', () => {
    logError('s_failed', 'plain string')
    expect(JSON.parse(logged())).toMatchObject({ level: 'error', event: 's_failed', message: 'plain string' })
    spy.mockClear()
    logError('n_failed')
    expect(JSON.parse(logged())).toMatchObject({ level: 'error', event: 'n_failed' })
  })

  it('still logs the failure when the extra fields cannot be serialised', () => {
    const cyclic = {}
    cyclic.self = cyclic
    expect(() => logError('c_failed', new Error('x'), { cyclic })).not.toThrow()
    expect(JSON.parse(logged())).toMatchObject({ level: 'error', event: 'c_failed' })
  })
})

describe('server code logs failures through logError', () => {
  // A bare console.error on a server path writes unstructured (often
  // multi-line) output that the app-errors metric no longer counts, so the
  // failure would never alarm.
  function jsFiles(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      const p = path.join(dir, d.name)
      if (d.isDirectory()) return jsFiles(p)
      return /\.(js|mjs)$/.test(d.name) ? [p] : []
    })
  }

  it('has no console.error in app/api or lib (except lib/errorLog.js)', () => {
    const offenders = [...jsFiles(path.join(ROOT, 'app/api')), ...jsFiles(path.join(ROOT, 'lib'))]
      .filter((f) => path.relative(ROOT, f) !== path.join('lib', 'errorLog.js'))
      .filter((f) => /console\.error\s*\(/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f))
    expect(offenders).toEqual([])
  })
})
