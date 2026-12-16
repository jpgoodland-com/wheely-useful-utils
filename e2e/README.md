# End-to-end UX tests (Playwright)

Browser tests for the main user journeys, run in Chromium, Firefox and WebKit (Safari's engine), plus phone-sized Chrome and Safari. Jest (`npm test`) still covers logic, API routes and components; these specs cover what jsdom can't: real layout, navigation, hydration, 3D transforms and canvas drawing.

## Running

```bash
docker compose up -d dynamodb-local   # once; the suite never talks to real AWS
npx playwright install                # once per Playwright upgrade
npm run test:e2e                      # all projects
npm run test:e2e -- --project=webkit  # one browser
npm run test:e2e:ui                   # interactive runner
npx playwright show-report            # last HTML report
npm run test:e2e -- --trace on        # record traces locally (CI records one on each retry)
```

Playwright starts `next dev` on port 3100 (`E2E_PORT` to change it) with `OAUTH_MOCK=true` and fake AWS keys, and stops it afterwards. Set `E2E_REUSE_SERVER=1` to reuse a server already on that port, but only one started with the same env, since its env is not checked. Global setup creates the DynamoDB tables (and adds any index an older local table is missing) and automatically discovers and compiles every `app/**/page.js` and `app/**/route.js` once (`e2e/routes.js`), sending a distinct `X-Forwarded-For` per route so warm-up never trips `proxy.js` rate limits. After a large change to shared server modules, the first run can still fail while those recompile (pages stuck loading, signed out); run it again before debugging.

**Firefox on macOS:** Playwright's Firefox build can exit at launch ("Could not find profile folder"), so the `firefox` project is skipped on macOS unless `E2E_FIREFOX=1`. It runs in CI on Linux.

**In CI** (`.github/workflows/test.yml`), the suite runs on GitHub-hosted runners in the official `mcr.microsoft.com/playwright` image (browsers and system libraries preinstalled), with DynamoDB Local as a service container at `http://dynamodb-local:8000`. There are four jobs: `chromium mobile-chrome`, `firefox`, `webkit` and `mobile-safari`. When you upgrade `@playwright/test`, update the image tag to match: `__tests__/infra/deploy-gates.test.js` fails until you do. To run one CI shard locally: `npm run test:e2e -- --project=webkit`.

## Writing specs

- Import `test`/`expect` from `./fixtures`, not `@playwright/test`.
- Ask for the `user` fixture to get a brand-new signed-in account (mock OAuth, unique email), so tests never share data and can run in parallel.
- Each test sends its own `X-Forwarded-For`, so the proxy's per-IP rate limits apply per test.
- On server-rendered pages (login, sign up, the OAuth sandbox), call `waitForHydration(locator)` before the first click; earlier clicks are silently lost.
- Prefer roles, labels and visible text over CSS classes. CSS Module class names are only stable in `next dev`, which the coin face check relies on.
- Use `secondUser`-style contexts for journeys that need two people (organizations, teams, sharing): `newContext(browser, options)` from `./fixtures` (it stubs web fonts like the `context` fixture) with its own `X-Forwarded-For`, then `signIn(page, uniqueEmail("…"), headers)` from `./fixtures`. Close the context at the end of the test.
- Set up state the UI can't create yet (orgs, teams, team or org shares) with same-origin calls from the page: the specs' small `api(page, method, url, body)` helper runs `fetch` in the page, so it carries that user's session cookie and passes the same CSRF origin check as the app's own requests.
- Set up what a test isn't about through the API, not the UI. `createOrgViaApi`, `createJoinLinkViaApi` and `joinOrgViaApi` in `./fixtures` create and join orgs. They use `page.request`, which sends no `Origin` header (allowed as a non-browser client) and works before the page has loaded anything. The first test in `orgs.spec.js` covers creating and joining through the UI.
- Web fonts (Google Fonts) are answered with an empty stylesheet, so tests don't wait on, or depend on, Google.
- Use one org per test with a random name (`crypto.randomBytes`), since org short names are unique across the whole database.
- Admin pages need a platform admin with an MFA session: use the worker-scoped `mfaAdmin` fixture and `await context.addCookies(mfaAdmin.cookies)`. Each worker signs up its own allowlisted admin (`e2e/mfaAdmins.js`, added to `ADMIN_EMAILS` by `playwright.config.js` with a per-run `E2E_RUN_ID`) and turns on an authenticator app once. `e2e-admin@example.com` stays without MFA for the "no two-step verification, no admin rights" tests.

## Specs

| Spec | Covers |
|---|---|
| `auth.spec.js` | sign up, sign in (password and mock OAuth), generic errors, verification and reset |
| `sessions.spec.js`, `mfa.spec.js` | signed-in devices and revocation; authenticator app, recovery codes and passkeys (virtual authenticator) |
| `security-headers.spec.js`, `audit.spec.js` | CSP nonce, HSTS, cookies, cross-site requests; a user's own activity log, and the platform audit log closed to anyone without admin two-step verification |
| `admin-metrics.spec.js` | the usage metrics page for MFA admins (7/28-day tables, CSV download), refused to everyone else |
| `dashboard.spec.js` | feature cards and navigation |
| `orgs.spec.js`, `teams.spec.js` | creating and joining orgs, roles, ownership transfer, deletion and restore; teams, leads and removal |
| `wheel.spec.js`, `coin-flip.spec.js`, `capacity-planner.spec.js` | each feature, plus sharing with a team and losing access when removed from the org |

## Why `next dev`, and keeping it stable

- **Why not `next build && next start`?** Next.js forces `NODE_ENV=production` for production builds and `next start`. Several fail-closed security checks disable test shortcuts under `NODE_ENV=production`: `lib/oauth.js` refuses mock OAuth, `lib/crypto/secretBox.js` and `lib/metrics.js` require KMS keys, `lib/sessions/store.js` and `lib/mfa/challengeCookie.js` emit `Secure` / `__Host-session` cookies (which WebKit drops over `http://localhost`), `proxy.js` blocks `/auth/mock`, and `lib/featureRegistry.js` hides `dev` cards tested by `dashboard.spec.js`. Adding production-mode bypass flags for e2e would weaken those boundaries.
- **Automatic route warm-up (`e2e/routes.js`, `e2e/global-setup.js`):** every `app/**/page.js` and `app/**/route.js` (except `/api/health`) is compiled once before workers start (checked by `__tests__/infra/e2e-warmup.test.js`). Without it, a worker hitting an uncompiled route made Turbopack compile it on the shared dev server, stalling API calls for seconds and broadcasting `[Fast Refresh] rebuilding` to every open page.
- **Single-request org page load (`GET /api/orgs/:orgId?include=details`):** `lib/orgs/details.js` returns the org and the lists the caller may see behind one session and membership check, instead of a six-request waterfall.
- **Wait for the request, not just the UI.** Specs that save something (`theme.spec.js`, `mfa.spec.js`, `audit.spec.js`) register `page.waitForResponse` before the click and assert it, so a slow or dropped save fails with "waiting for response" instead of an ambiguous missing status.
- **React StrictMode runs effects twice in development.** `mfa.spec.js`'s `openMfaForm(page)` waits for `/api/auth/mfa/challenge` to go quiet before interacting, so a late duplicate reply can't reset the form's mode under the test.
- **Hydration.** `auth.spec.js` watches for a native form navigation while waiting for the sign-up hint, so a click that lands before hydration fails with that cause.
- **Retries only on connection resets.** `setupRequest` in `fixtures.js` retries fixture setup calls (sign-in, MFA start, org helpers, `mfaAdmin`, `signOut`) up to 3 times on `ECONNRESET` only, and keeps the callers' status assertions.
- **Coin face check.** At rest, `CoinFlipper` hides the face turned away (`.restHeads` / `.restTails`) instead of relying on `backface-visibility`, which WebKit renderers can ignore. `coin-flip.spec.js` captures its reference shots once per test, takes element screenshots at `scale: "css"`, and waits for animations to settle before sampling, so polling stays fast on software-rendered WebKit.

## Known failures

None.

## Change-based test selection in CI

On pull requests, `.github/workflows/test.yml` runs `node ci/select-tests.js` against `ci/test-map.json` to pick only the DynamoDB Local integration and Playwright specs affected by the PR's changed files:

- **Docs-only PRs** skip Jest, integration, and Playwright while still reporting green `test` and `Playwright end-to-end tests` checks.
- **Terraform-only PRs** run full Jest (including `terraform-*.test.js` and `terraform-cli.test.js`) and skip integration and Playwright.
- **Single-feature PRs** run full Jest + coverage, only the impacted integration tests, and only the impacted Playwright specs across all five browser projects (`chromium`, `mobile-chrome`, `firefox`, `webkit`, `mobile-safari`).
- **Shared/core, CI, config, unmapped paths, or classifier errors** fail open to the full suite.
- **`main` pushes are always full.** Every push to `main` runs the entire suite unconditionally.

### Adding a new feature area

1. Add an entry under `areas` in `ci/test-map.json` with `description`, `runJest: true`, `integration` (array of `__tests__/integration/*.test.js` paths), `e2e` (array of `e2e/*.spec.js` paths), and `patterns` (repo-relative globs covering its `app/`, `components/`, `lib/`, and spec files).
2. If the new code is shared across features or security/session boundaries, add its patterns to `areas.core` (`full: true`) instead.
3. Run `npx jest __tests__/infra/ci-test-selection.test.js` — it fails automatically if any file under `app/`, `components/`, `lib/`, or `e2e/` matches no manifest entry, or if any referenced spec does not exist.

### Forcing a full run on a PR

- Add the **`ci:full`** label to the pull request (the `labeled` trigger re-runs `test.yml` automatically with the full suite), or
- Trigger **NPM Test Suites Execution** manually via **Actions → Run workflow** (`workflow_dispatch`).
