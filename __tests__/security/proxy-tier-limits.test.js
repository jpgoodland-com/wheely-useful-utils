/**
 * Prove that each per-route rate-limit tier allows its documented
 * limit, with the real rate limiter.
 *
 * The original bug (fixed in PR #56) was that proxy.js called
 * checkRateLimit twice per request on per-route tiers, so every request
 * counted twice and each limit was halved. __tests__/proxy.test.js mocks
 * checkRateLimit, so it cannot catch a double count; this file drives the
 * real proxy() against the real sliding-window limiter in
 * lib/rateLimit.js and fails if a tier blocks before its documented limit
 * (e.g. because a request is counted more than once) or allows more.
 *
 * State reset: lib/rateLimit.js keeps its buckets in a module-level Map and
 * exports no reset helper, so every test gets a fresh module instance (and
 * therefore a fresh, empty store) via jest.isolateModules — the proxy in
 * each test is loaded inside the same isolated registry as its limiter.
 * Each test also uses a unique x-forwarded-for address, so the global
 * circuit-breaker bucket (keyed `global:<ip>`) never sees another test's
 * requests.
 */

const { NextRequest } = require('next/server')
// Stateless reads only: TIERS (the documented limits) and getTier (the
// path/method → tier mapping). The proxy used by the tests is loaded fresh
// per test below, against a fresh rate-limit store.
const { TIERS, getTier } = require('@/proxy')

// One (path, method) sample per per-route tier. Each test asserts the
// sample maps to the tier it is meant to exercise, so a wrong pair fails
// loudly instead of silently testing another tier.
const SAMPLE_REQUESTS = {
  'auth-mutate': { path: '/api/auth/login', method: 'POST' },
  spin: { path: '/api/wheels/w1/spin', method: 'POST' },
  'coin-toss': { path: '/api/coin-flip/toss', method: 'POST' },
  'coin-config': { path: '/api/coin-flip/config', method: 'POST' },
  'capacity-share': { path: '/api/capacity-plans/p1/members', method: 'PUT' },
  'capacity-export': { path: '/api/capacity-plans/p1/export', method: 'POST' },
  'org-share': { path: '/api/orgs/o1/members', method: 'PUT' },
  'api-general': { path: '/api/wheels', method: 'GET' },
}

// Every tier in proxy.js except `global` (the global circuit-breaker is
// exercised implicitly: its per-IP bucket must never trip on its own).
const PER_ROUTE_TIERS = Object.keys(TIERS).filter((tier) => tier !== 'global')

describe('proxy - documented limit per tier', () => {
  let proxy
  let ipSeq = 0
  let ip
  let warn

  beforeEach(() => {
    // Fresh isolated registry: the proxy captured here bound its own fresh
    // lib/rateLimit module, so its sliding-window store starts empty.
    jest.isolateModules(() => {
      ;({ proxy } = require('@/proxy'))
    })
    ipSeq += 1
    // Unique client address per test: buckets are keyed `<tier>:<ip>` and
    // `global:<ip>`, so no test shares state with any other, and the global
    // tier (300 req/60 s) can never trip on leftover traffic.
    ip = `10.99.${ipSeq}.1`
    // The first blocked request of each test logs one `rate_limited` event;
    // capture it (and keep Jest's output clean).
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => warn.mockRestore())

  function request(path, method) {
    return new NextRequest(`http://localhost${path}`, {
      method,
      headers: { 'x-forwarded-for': ip },
    })
  }

  const securityEvents = () => warn.mock.calls.map(([line]) => JSON.parse(line))

  it('covers every per-route tier in TIERS exactly once', () => {
    expect(Object.keys(SAMPLE_REQUESTS).sort()).toEqual(PER_ROUTE_TIERS.slice().sort())
  })

  for (const tier of PER_ROUTE_TIERS) {
    const { limit } = TIERS[tier]

    it(`${tier}: allows exactly ${limit} requests, then 429s`, () => {
      const { path, method } = SAMPLE_REQUESTS[tier]

      // The sample must map to the tier under test.
      expect(getTier(path, method)).toBe(tier)

      // Every request also consumes a `global:<ip>` slot, so the global
      // circuit-breaker would mask this tier if the tier's documented limit
      // exceeded TIERS.global.limit. None do today (largest tier: 120,
      // global: 300); if that ever changes, adjust only the affected case
      // here — don't change production limits.
      const allowed = Math.min(limit, TIERS.global.limit)
      expect(allowed).toBe(limit)

      // Exactly `limit` requests must be allowed.
      let last
      for (let i = 0; i < allowed; i += 1) {
        last = proxy(request(path, method))
        expect(last.status).not.toBe(429)
      }

      // The last allowed request has consumed the whole budget. Remaining
      // hits 0 exactly at the limit only when each request is counted once
      // per tier — a second checkRateLimit call per request (the
      // bug) would reach 0 at half the limit.
      expect(last.headers.get('X-RateLimit-Remaining')).toBe('0')
      expect(last.headers.get('X-RateLimit-Limit')).toBe(String(limit))

      // One more request trips the tier.
      const blocked = proxy(request(path, method))
      expect(blocked.status).toBe(429)
      expect(blocked.headers.get('Retry-After')).toBeTruthy()

      // The first block is logged once, naming this tier (not `global`),
      // which also proves the global circuit-breaker never tripped first.
      expect(securityEvents()).toEqual([
        expect.objectContaining({ securityEvent: 'rate_limited', tier, ip }),
      ])
    })
  }
})
