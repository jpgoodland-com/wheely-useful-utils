/**
 * Security tests for request-level logging, `instrumentation.js`
 * `onRequestError`, shared log sanitization, and trace-ID correlation.
 *
 * Covers all 5 required cases from the request-logging security review:
 *   1. No query secrets/PII across sensitive URLs (request logger & onRequestError)
 *   2. No sensitive headers, spoofed XFF, or user identity
 *   3. Path PII (raw & %40 emails), truncation (<= 256), and log-injection resistance
 *   4. Trace-ID sanitization, non-generation, keep-alive isolation, and propagation
 *   5. Metric-filter non-collision (level: "info", no securityEvent, GET /api/health skip)
 */
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { logError } = require('@/lib/errorLog')
const { logSecurityEvent } = require('@/lib/securityLog')
const {
  sanitizePath,
  sanitizeTraceId,
  sanitizeMethod,
  extractTraceId,
} = require('@/lib/logSanitize')
const {
  buildRequestLogEntry,
  logRequest,
  installHttpRequestLogger,
  uninstallHttpRequestLogger,
} = require('@/lib/requestLog')
const { register, onRequestError } = require('@/instrumentation')
const { orgRoute } = require('@/lib/orgs/http')
const { accessRoute } = require('@/lib/access/http')

jest.mock('@/lib/session', () => ({
  getSession: jest.fn(async () => ({ userId: 'u-test', authAt: Date.now() })),
  requireRecentAuth: jest.fn(() => null),
}))

const ALLOWED_REQUEST_KEYS = new Set([
  'level',
  'type',
  'at',
  'method',
  'path',
  'traceId',
  'status',
  'durationMs',
])

const SENSITIVE_URLS = [
  { url: '/api/auth/callback/google?code=oauth-secret-code-123&state=csrf-state-456', expectedPath: '/api/auth/callback/google', secrets: ['oauth-secret-code-123', 'csrf-state-456', 'code=', 'state='] },
  { url: '/verify?userId=user-secret-01&token=verify-secret-tok', expectedPath: '/verify', secrets: ['user-secret-01', 'verify-secret-tok', 'userId=', 'token='] },
  { url: '/reset-password?userId=user-secret-02&token=reset-secret-tok', expectedPath: '/reset-password', secrets: ['user-secret-02', 'reset-secret-tok'] },
  { url: '/orgs/join?token=org-join-secret', expectedPath: '/orgs/join', secrets: ['org-join-secret'] },
  { url: '/api/orgs/invites/accept?token=org-invite-secret', expectedPath: '/api/orgs/invites/accept', secrets: ['org-invite-secret'] },
  { url: '/signup/invite?token=signup-invite-secret', expectedPath: '/signup/invite', secrets: ['signup-invite-secret'] },
  { url: '/api/admin/invite/accept?token=admin-invite-secret', expectedPath: '/api/admin/invite/accept', secrets: ['admin-invite-secret'] },
  { url: '/api/users/search?q=alice@example.com', expectedPath: '/api/users/search', secrets: ['alice@example.com', 'alice', 'example.com'] },
  { url: '/api/orgs/o1/directory?q=bob@example.com', expectedPath: '/api/orgs/o1/directory', secrets: ['bob@example.com', 'bob', 'example.com'] },
  { url: '/login?next=https://app.example/reset-password?token=nested-secret-tok', expectedPath: '/login', secrets: ['nested-secret-tok', 'next='] },
  { url: '/api/auth/oauth/google?next=/orgs/join?token=oauth-next-secret', expectedPath: '/api/auth/oauth/google', secrets: ['oauth-next-secret', 'next='] },
]

function httpRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, agent } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers, agent }, (res) => {
      res.resume()
      res.on('end', () => resolve({ status: res.statusCode }))
    })
    req.on('error', reject)
    req.end()
  })
}

async function withServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await fn(port)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

describe('request-level logging security & correlation', () => {
  let infoSpy
  let errorSpy
  let warnSpy

  beforeEach(() => {
    uninstallHttpRequestLogger()
    infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {})
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    uninstallHttpRequestLogger()
    infoSpy.mockRestore()
    errorSpy.mockRestore()
    warnSpy.mockRestore()
  })

  // ── Case 1: No query secrets / PII ──────────────────────────────────────────

  describe('1. no query secrets or PII on sensitive URLs', () => {
    it.each(SENSITIVE_URLS)(
      'request logger strips query secrets/PII from $expectedPath',
      async ({ url, expectedPath, secrets }) => {
        installHttpRequestLogger()
        await withServer(
          (_req, res) => {
            res.writeHead(200)
            res.end('ok')
          },
          async (port) => {
            await httpRequest(port, { path: url })
          }
        )

        expect(infoSpy).toHaveBeenCalledTimes(1)
        const [line] = infoSpy.mock.calls[0]
        const entry = JSON.parse(line)
        expect(entry.path).toBe(expectedPath)
        expect(line).not.toContain('?')
        for (const secret of secrets) {
          expect(line).not.toContain(secret)
        }
        expect(errorSpy).not.toHaveBeenCalled()
      }
    )

    it.each(SENSITIVE_URLS)(
      'onRequestError strips query secrets/PII from $expectedPath',
      ({ url, expectedPath, secrets }) => {
        onRequestError(
          new Error('boom'),
          { path: url, method: 'GET', headers: { 'x-amzn-trace-id': 'Root=1-67890abc-1234567890abcdef12345678' } },
          { routePath: expectedPath, routeType: 'route' }
        )

        expect(errorSpy).toHaveBeenCalledTimes(1)
        const [line] = errorSpy.mock.calls[0]
        const entry = JSON.parse(line)
        expect(entry).toMatchObject({
          level: 'error',
          event: 'unhandled_request_error',
          method: 'GET',
          path: expectedPath,
          routePath: expectedPath,
          routeType: 'route',
          traceId: 'Root=1-67890abc-1234567890abcdef12345678',
        })
        expect(line).not.toContain('?')
        for (const secret of secrets) {
          expect(line).not.toContain(secret)
        }
        expect(infoSpy).not.toHaveBeenCalled()
      }
    )
  })

  // ── Case 2: No sensitive headers or user identity ───────────────────────────

  describe('2. no sensitive headers, spoofed XFF, or user identity', () => {
    const sensitiveHeaders = {
      cookie: '__Host-session=sess-secret-999',
      authorization: 'Bearer jwt-secret-888',
      referer: 'https://host.example/reset-password?token=ref-secret-777',
      'x-forwarded-for': '1.1.1.1, 203.0.113.9',
      'user-agent': 'SecretCustomAgent/9.9',
      'x-amzn-trace-id': 'Root=1-67890abc-abcdef1234567890abcdef12',
    }
    const forbiddenSubstrings = [
      '__Host-session',
      'sess-secret-999',
      'Bearer',
      'jwt-secret-888',
      'ref-secret-777',
      'reset-password',
      '1.1.1.1',
      '203.0.113.9',
      'SecretCustomAgent',
      'userId',
    ]

    it('HTTP request logger emits only allowlisted fields and zero header/identity leaks', async () => {
      installHttpRequestLogger()
      await withServer(
        (_req, res) => {
          res.writeHead(201)
          res.end('created')
        },
        async (port) => {
          await httpRequest(port, { method: 'POST', path: '/api/wheels', headers: sensitiveHeaders })
        }
      )

      expect(infoSpy).toHaveBeenCalledTimes(1)
      const [line] = infoSpy.mock.calls[0]
      const entry = JSON.parse(line)

      for (const key of Object.keys(entry)) {
        expect(ALLOWED_REQUEST_KEYS.has(key)).toBe(true)
      }
      expect(entry).toMatchObject({
        level: 'info',
        type: 'request',
        method: 'POST',
        path: '/api/wheels',
        traceId: 'Root=1-67890abc-abcdef1234567890abcdef12',
        status: 201,
      })
      expect(typeof entry.durationMs).toBe('number')
      expect(entry.durationMs).toBeGreaterThanOrEqual(0)
      expect(entry.ip).toBeUndefined()

      for (const secret of forbiddenSubstrings) {
        expect(line).not.toContain(secret)
      }
    })

    it('onRequestError never logs sensitive headers, spoofed XFF, or userId', () => {
      onRequestError(
        Object.assign(new Error('render failed'), { digest: '2781634123' }),
        { path: '/dashboard?userId=u999', method: 'GET', headers: sensitiveHeaders },
        { routePath: '/dashboard', routeType: 'render' }
      )

      expect(errorSpy).toHaveBeenCalledTimes(1)
      const [line] = errorSpy.mock.calls[0]
      const entry = JSON.parse(line)
      expect(entry.digest).toBe('2781634123')
      for (const secret of [...forbiddenSubstrings, 'u999']) {
        expect(line).not.toContain(secret)
      }
    })
  })

  // ── Case 3: Path PII, truncation & log-injection resistance ─────────────────

  describe('3. path PII redaction, truncation, and log-injection resistance', () => {
    it('redacts raw and %40-encoded email addresses in path segments', () => {
      expect(sanitizePath('/users/alice.smith+1@example.co.uk/profile')).toBe('/users/[email]/profile')
      expect(sanitizePath('/users/bob%40example.com/settings')).toBe('/users/[email]/settings')
      expect(sanitizePath('/users/carol%2Btag%40sub.example%2Eorg/edit')).toBe('/users/[email]/edit')
      expect(sanitizePath('https://app.example/users/dave@example.com?token=abc#frag')).toBe('/users/[email]')
      expect(sanitizePath('/orgs/join#secret-fragment')).toBe('/orgs/join')
    })

    it('redacts emails before truncating at 256 chars so boundary emails never leak', () => {
      const boundaryPath = '/' + 'a'.repeat(250) + '/secret@example.com'
      const safe = sanitizePath(boundaryPath)
      expect(safe.length).toBeLessThanOrEqual(256)
      expect(safe).not.toContain('secret')
      expect(safe).not.toContain('example.com')
    })

    it('strips CRLF / control chars and resists embedded JSON log injection', () => {
      const entry = logRequest({
        method: 'GET',
        path: '/api/test\r\n{"level":"error","event":"injected"}\x00\x1f?token=s3cr3t',
        status: 404,
        durationMs: 3,
      })
      expect(infoSpy).toHaveBeenCalledTimes(1)
      const [line] = infoSpy.mock.calls[0]
      expect(line).not.toMatch(/[\r\n]/)
      expect(line).not.toContain('s3cr3t')
      const parsed = JSON.parse(line)
      expect(parsed.level).toBe('info')
      expect(parsed.type).toBe('request')
      expect(parsed.path).not.toMatch(/[\x00-\x1f\x7f]/)
      expect(entry.level).toBe('info')
    })

    it('truncates 4 KB paths to <= 256 chars and stays linear-time on 10 KB adversarial paths', () => {
      const huge = '/' + 'a'.repeat(4096)
      const safe = sanitizePath(huge)
      expect(safe.length).toBe(256)

      const start = performance.now()
      const redosProbe = '/' + 'a%40'.repeat(2500) + '/' + 'b@'.repeat(2500)
      const probeResult = sanitizePath(redosProbe)
      const elapsed = performance.now() - start
      expect(probeResult.length).toBeLessThanOrEqual(256)
      expect(elapsed).toBeLessThan(50)
    })

    it('handles empty, non-string, and malformed absolute URL paths safely', () => {
      expect(sanitizePath('')).toBe('/')
      expect(sanitizePath(null)).toBe('/')
      expect(sanitizePath('\r\n')).toBe('/')
      expect(sanitizePath('http://[::invalid]/foo?secret=1')).toBe('/foo')
      expect(sanitizeMethod('post\r\n123')).toBe('POST')
      expect(sanitizeMethod('')).toBe('UNKNOWN')
      expect(sanitizeMethod(null)).toBe('UNKNOWN')
    })
  })

  // ── Case 4: Trace ID sanitization & propagation ─────────────────────────────

  describe('4. trace-ID sanitization, non-generation, and propagation', () => {
    it('propagates valid x-amzn-trace-id to both request logs and logError() lines via AsyncLocalStorage', async () => {
      const traceId = 'Root=1-67890abc-1234567890abcdef12345678;Self=1-67890abc-0000'
      installHttpRequestLogger()

      await withServer(
        async (_req, res) => {
          await new Promise((r) => setTimeout(r, 5))
          logError('downstream_boom', new Error('db timeout'))
          logSecurityEvent('login_failed', { reason: 'bad_password' })
          res.writeHead(500)
          res.end('Internal Error')
        },
        async (port) => {
          await httpRequest(port, {
            method: 'POST',
            path: '/api/auth/login',
            headers: { 'x-amzn-trace-id': traceId },
          })
        }
      )

      expect(errorSpy).toHaveBeenCalledTimes(1)
      const errEntry = JSON.parse(errorSpy.mock.calls[0][0])
      expect(errEntry).toMatchObject({
        level: 'error',
        event: 'downstream_boom',
        traceId,
      })

      expect(warnSpy).toHaveBeenCalledTimes(1)
      const secEntry = JSON.parse(warnSpy.mock.calls[0][0])
      expect(secEntry).toMatchObject({
        securityEvent: 'login_failed',
        traceId,
      })

      expect(infoSpy).toHaveBeenCalledTimes(1)
      const reqEntry = JSON.parse(infoSpy.mock.calls[0][0])
      expect(reqEntry).toMatchObject({
        level: 'info',
        type: 'request',
        method: 'POST',
        path: '/api/auth/login',
        status: 500,
        traceId,
      })
    })

    it('never synthesizes a traceId when absent and isolates keep-alive sockets', async () => {
      installHttpRequestLogger()
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })

      try {
        await withServer(
          (req, res) => {
            if (req.url === '/second') {
              logError('second_failed', new Error('oops'))
            }
            res.writeHead(200)
            res.end('ok')
          },
          async (port) => {
            await httpRequest(port, {
              path: '/first',
              headers: { 'x-amzn-trace-id': 'Root=1-first-trace' },
              agent,
            })
            await httpRequest(port, { path: '/second', agent })
          }
        )
      } finally {
        agent.destroy()
      }

      expect(infoSpy).toHaveBeenCalledTimes(2)
      const firstLog = JSON.parse(infoSpy.mock.calls[0][0])
      const secondLog = JSON.parse(infoSpy.mock.calls[1][0])
      expect(firstLog.traceId).toBe('Root=1-first-trace')
      expect(secondLog.traceId).toBeUndefined()

      expect(errorSpy).toHaveBeenCalledTimes(1)
      const secondErr = JSON.parse(errorSpy.mock.calls[0][0])
      expect(secondErr.traceId).toBeUndefined()
    })

    it('sanitizes adversarial x-amzn-trace-id values (quotes, newlines, >128 chars, invalid)', () => {
      const injected = 'Root=1-abc"\r\n{"level":"error"}\t'
      const cleaned = sanitizeTraceId(injected)
      expect(cleaned).toMatch(/^[A-Za-z0-9=;_-]+$/)
      expect(cleaned).not.toMatch(/["\r\n{}:]/)

      const overlong = 'Root=1-' + 'f'.repeat(500)
      expect(sanitizeTraceId(overlong)).toHaveLength(128)

      expect(sanitizeTraceId('""\r\n{}')).toBeNull()
      expect(sanitizeTraceId('')).toBeNull()
      expect(sanitizeTraceId(undefined)).toBeNull()
      expect(sanitizeTraceId(['Root=1-arr', 'Root=1-ignored'])).toBe('Root=1-arr')

      // Works with Headers, lowercase objects, and mixed-case header maps
      const webHeaders = new Headers({ 'X-Amzn-Trace-Id': 'Root=1-web-headers' })
      expect(extractTraceId(webHeaders)).toBe('Root=1-web-headers')
      expect(extractTraceId({ 'X-Amzn-Trace-Id': 'Root=1-mixed-case' })).toBe('Root=1-mixed-case')
      expect(extractTraceId(null)).toBeNull()

      onRequestError(
        new Error('boom'),
        { path: '/test', method: 'GET', headers: { 'x-amzn-trace-id': injected } },
        {}
      )
      const [line] = errorSpy.mock.calls[0]
      expect(line).not.toMatch(/[\r\n]/)
      expect(JSON.parse(line).traceId).toBe(cleaned)
    })

    it('propagates x-amzn-trace-id from Request headers inside orgRoute and accessRoute on 500s', async () => {
      const traceId = 'Root=1-67890abc-routehelper1234567890ab'
      const req = new Request('https://app.example/api/orgs', {
        headers: { 'x-amzn-trace-id': traceId },
      })

      const orgRes = await orgRoute(req, 'List orgs', async () => {
        throw new Error('dynamo failure')
      })
      expect(orgRes.status).toBe(500)
      expect(JSON.parse(errorSpy.mock.calls[0][0])).toMatchObject({
        level: 'error',
        event: 'route_failed',
        route: 'List orgs',
        traceId,
      })

      errorSpy.mockClear()
      const accessRes = await accessRoute(req, 'Get access', async () => {
        throw new Error('dynamo failure')
      })
      expect(accessRes.status).toBe(500)
      expect(JSON.parse(errorSpy.mock.calls[0][0])).toMatchObject({
        level: 'error',
        event: 'route_failed',
        route: 'Get access',
        traceId,
      })
    })
  })

  // ── Case 5: Metric-filter non-collision & /api/health skip ──────────────────

  describe('5. metric-filter non-collision and /api/health skip', () => {
    it('always sets level: "info" (never "error") even for 500s, never sets securityEvent, and covers paths containing "error"', async () => {
      installHttpRequestLogger()
      await withServer(
        (req, res) => {
          res.writeHead(req.url.startsWith('/api/error') ? 500 : 200)
          res.end('done')
        },
        async (port) => {
          await httpRequest(port, { path: '/api/error-check' })
        }
      )

      expect(infoSpy).toHaveBeenCalledTimes(1)
      const [line] = infoSpy.mock.calls[0]
      const entry = JSON.parse(line)
      expect(entry.level).toBe('info')
      expect(entry.level).not.toBe('error')
      expect(entry.securityEvent).toBeUndefined()
      expect(entry.status).toBe(500)
      expect(entry.path).toBe('/api/error-check')
      expect(errorSpy).not.toHaveBeenCalled()
    })

    it('skips GET /api/health (with or without query string) but logs non-GET /api/health', async () => {
      installHttpRequestLogger()
      await withServer(
        (_req, res) => {
          res.writeHead(200)
          res.end('ok')
        },
        async (port) => {
          await httpRequest(port, { method: 'GET', path: '/api/health' })
          await httpRequest(port, { method: 'GET', path: '/api/health?probe=1' })
          await httpRequest(port, { method: 'POST', path: '/api/health' })
        }
      )

      expect(infoSpy).toHaveBeenCalledTimes(1)
      const entry = JSON.parse(infoSpy.mock.calls[0][0])
      expect(entry).toMatchObject({ method: 'POST', path: '/api/health', status: 200 })
    })

    it('omits status and durationMs when not measured and ignores non-allowlisted fields', () => {
      const entry = buildRequestLogEntry({
        method: 'GET',
        path: '/about',
        status: 'not-a-number',
        durationMs: -1,
        securityEvent: 'rate_limited',
        level: 'error',
        userId: 'u1',
        ip: '203.0.113.1',
      })
      expect(entry.level).toBe('info')
      expect(entry.type).toBe('request')
      expect(entry.status).toBeUndefined()
      expect(entry.durationMs).toBeUndefined()
      expect(entry.securityEvent).toBeUndefined()
      expect(entry.userId).toBeUndefined()
      expect(entry.ip).toBeUndefined()
    })

    it('instrumentation register() installs once in nodejs runtime and skips non-nodejs runtimes', async () => {
      const prev = process.env.NEXT_RUNTIME
      try {
        process.env.NEXT_RUNTIME = 'edge'
        await register()
        await withServer(
          (_req, res) => {
            res.writeHead(200)
            res.end('ok')
          },
          async (port) => {
            await httpRequest(port, { path: '/edge-noop' })
          }
        )
        expect(infoSpy).not.toHaveBeenCalled()

        process.env.NEXT_RUNTIME = 'nodejs'
        await register()
        await register() // idempotent: must not double-log

        await withServer(
          (_req, res) => {
            res.writeHead(200)
            res.end('ok')
          },
          async (port) => {
            await httpRequest(port, { path: '/once' })
          }
        )
        expect(infoSpy).toHaveBeenCalledTimes(1)
      } finally {
        if (prev === undefined) delete process.env.NEXT_RUNTIME
        else process.env.NEXT_RUNTIME = prev
      }
    })

    it('keeps productionBrowserSourceMaps disabled in next.config.mjs', () => {
      const src = fs.readFileSync(path.resolve(__dirname, '../../next.config.mjs'), 'utf8')
      expect(src).not.toMatch(/productionBrowserSourceMaps\s*:\s*true/)
    })
  })
})
