/**
 * Scanner probe paths get an immediate empty 404 from proxy.js
 * (defense in depth behind the WAF rule that lands in phase 2).
 *
 * Drives the real proxy() against the real sliding-window limiter — like
 * __tests__/security/proxy-tier-limits.test.js, jest.isolateModules gives
 * each test a fresh module registry (and therefore a fresh, empty rate-limit
 * store), and each test uses a unique client address so no bucket is shared.
 */

const { NextRequest } = require('next/server')
// Stateless read only: TIERS documents the global limit the burst test uses.
const { TIERS } = require('@/proxy')

describe('proxy - scanner probe paths', () => {
  let proxy
  let ipSeq = 0
  let ip
  let warn

  beforeEach(() => {
    jest.isolateModules(() => {
      ;({ proxy } = require('@/proxy'))
    })
    ipSeq += 1
    ip = `10.98.${ipSeq}.1`
    // The burst test's first blocked request logs one `rate_limited` event;
    // capture it (and keep Jest's output clean).
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => warn.mockRestore())

  function request(pathname, method = 'GET') {
    return new NextRequest(`http://localhost${pathname}`, {
      method,
      headers: { 'x-forwarded-for': ip },
    })
  }

  const securityEvents = () => warn.mock.calls.map(([line]) => JSON.parse(line))

  it.each([
    '/.env',
    '/.env.local',
    '/.git/config',
    '/wp-login.php',
    '/wp-admin/install.php',
    '/xmlrpc.php',
    '/phpmyadmin/index.php',
    '/cgi-bin/test.cgi',
    '/actuator/env',
    '/index.php',
    '/.ENV',
    '/WP-LOGIN.PHP',
  ])('returns an empty 404 with nosniff for %s', async (pathname) => {
    const res = proxy(request(pathname))
    expect(res.status).toBe(404)
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(await res.text()).toBe('')
  })

  it.each([
    '/',
    '/api/health',
    '/api/admin/users',
    '/api/admin/invite',
    '/api/coin-flip/config',
    '/settings/admin',
    '/settings/organizations',
    '/.well-known/microsoft-identity-association.json',
    '/hosts/index.json',
    '/coins/quarter-heads.webp',
    '/features/wheel',
    '/orgs/join',
  ])('never 404s %s', (pathname) => {
    const res = proxy(request(pathname))
    expect(res.status).not.toBe(404)
  })

  it('lets a probe burst consume the global budget, then 429s and logs once', () => {
    const { limit } = TIERS.global

    // Every probe is answered 404, but each one consumed a `global:<ip>`
    // slot before the fast 404 — the check sits after the global limiter on
    // purpose, so a probe flood still trips the circuit-breaker.
    for (let i = 0; i < limit; i += 1) {
      expect(proxy(request('/wp-login.php')).status).toBe(404)
    }

    const blocked = proxy(request('/wp-login.php'))
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('Retry-After')).toBeTruthy()
    expect(securityEvents()).toEqual([
      expect.objectContaining({ securityEvent: 'rate_limited', tier: 'global', ip }),
    ])
  })

  it.each([
    ['repeated "/." after a /.git prefix', '/.git' + '/.'.repeat(4_999), 404],
    ['long run ending in .php', '/' + 'x'.repeat(9_995) + '.php', 404],
    ['long benign page path', '/features/' + 'a'.repeat(9_990), 200],
  ])('handles a 10 KB adversarial path (%s) in under 50 ms', (_label, path, expectedStatus) => {
    // Shapes that blow up naive regex matching. The matcher uses anchored
    // startsWith/endsWith on the lowercased pathname only — no regular
    // expressions, so every shape stays linear.
    expect(path.length).toBeGreaterThanOrEqual(10_000)
    const start = Date.now()
    const res = proxy(request(path))
    expect(Date.now() - start).toBeLessThan(50)
    expect(res.status).toBe(expectedStatus)
  })
})