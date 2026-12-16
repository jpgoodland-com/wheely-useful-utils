<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->


# Project notes

Everything above the `END:nextjs-agent-rules` marker is managed by `next dev`; add project notes below it only.

## Conventions

- Plain JavaScript (no TypeScript), `@/` import alias, Vanilla CSS (`app/globals.css` utilities plus CSS Modules). No CSS frameworks.
- Pages under `app/features/<id>/` are client components: they call `useAuth()` and redirect to `/login` when signed out. Wrap `useSearchParams()` in `<Suspense>`.
- Route params are a Promise in this Next.js version: `const { id } = await params`.
- `proxy.js` (Next 16's replacement for middleware) only does HTTPS, HSTS, rate-limit tiers, the CSRF origin check (`lib/csrf.js`: state-changing requests whose `Origin` or `Sec-Fetch-Site` shows another site get a 403), the per-request nonce CSP (`lib/csp.js`; the root layout calls `await connection()` so every page renders with the nonce, and `next.config.mjs` must not set its own CSP) and a 404 for Server Action probes: any `Next-Action` header, or a `POST` to a page route (not `/api/*`) with a form or multipart body. The app has no Server Actions; remove both checks if you add a `"use server"` function, and don't add page routes that accept form posts while they are in place. Every API route must call `getSession()` itself, except `GET /api/health` (the ALB health check), which is public, touches no data, and skips the proxy's HTTPS redirect and rate limits.
- The service runs two Fargate Spot tasks (`desired_count = 2`). Keep per-request state out of process memory. The one exception today is `lib/rateLimit.js`, whose buckets are per task, so a client can get up to twice each limit.
- The container sets `KEEP_ALIVE_TIMEOUT=65000` (`terraform/ecs.tf`), which the standalone `server.js` uses as Node's keep-alive timeout. It must stay above the ALB idle timeout (60 s, the AWS default; `alb.tf` doesn't set `idle_timeout`), or the ALB can reuse a connection Node has just closed and return a 502. If you raise `idle_timeout`, raise this too; `__tests__/infra/terraform-keep-alive.test.js` checks it.
- API routes: read bodies with `readJsonLimited` (`lib/requestBody.js`); validate by copying known fields into a fresh object and rejecting prototype keys (`lib/objectGuard.js`); map domain errors to 400/403/404/409 and hide anything else behind a 500 `"Internal Error"`.

## Colours and theming

- Every UI colour is a token in the `:root` block at the top of `app/globals.css`. Use `var(--token)`, or `rgb(var(--token-rgb) / 0.15)` for translucent variants. `--tint-rgb` lifts a surface toward the text colour, and `--shade-rgb` darkens it.
- Physical objects keep fixed tokens that don't change with the theme: the coin (`--coin-*`) and the host's speech bubble (`--bubble-*`). The wheel and host canvases draw with their own fixed palettes.
- Themes: `:root` holds the dark values. The light values appear twice with identical content: under `:root[data-theme="light"]` and, for "system", under `@media (prefers-color-scheme: light) { :root:not([data-theme]) }`. `__tests__/ui/theme-tokens.test.js` keeps the copies identical and checks text contrast. A new token needs a light value only if the dark one doesn't work on a light background.
- The choice (`system` | `light` | `dark`) lives in a `theme` cookie that `app/layout.js` reads to render `<html data-theme>`, so there's no flash and no inline script under the CSP. It is also stored as `themePreference` on the primary `USER#` item (`PATCH /api/auth/preferences`); `lib/AuthContext.js` applies the account's choice when it differs from the cookie. Client code uses `lib/theme.js` (`useTheme`, `setTheme`); server code uses `lib/themeShared.js`.
- Lucide icons take token colours through `style={{ color: "var(--x)" }}`, not the `color` prop, because SVG attributes don't resolve `var()`.
- `__tests__/ui/no-raw-colors.test.js` fails on raw hex/rgb/hsl values outside the token block. Data colours (wheel slices, coin presets, brand logos, canvas palettes, colour-input values) go in its allowlist.

## Deploys

- Deploys run through a `workflow_run` chain (in this repository, `terraform.yml` and `deploy.yml` trigger only for the `release` branch; a fork that deploys from `main` changes both triggers and the matching assertion in `__tests__/infra/deploy-gates.test.js`): tests (`test.yml`) → Terraform (`terraform.yml`) → ECS (`deploy.yml`). A `workflow_run` job checks out the *current* tip of `main` by default, not the commit that was tested, so Terraform only runs when the triggering test run passed and its `head_sha` is still `github.sha`; both workflows check out that commit explicitly. If `main` has moved on, the newer commit's own test run deploys it.
- Each workflow has a `concurrency` group with `cancel-in-progress: false`, so runs queue instead of fighting over the Terraform state lock or being cancelled mid-apply. `__tests__/infra/deploy-gates.test.js` checks all of this.
- Images are tagged with the full commit SHA in the `IMMUTABLE` `wheel-app` ECR repository (retaining at least the last 10 tagged releases; Buildx cache uses the separate mutable `wheel-app-buildcache` repo). Terraform owns the task definition template (`aws_ecs_task_definition.app`, `skip_destroy = true`), and `aws_ecs_service.app` sets `lifecycle { ignore_changes = [task_definition] }` so `terraform apply` never rolls production back. `deploy.yml` describes the latest family revision, sets the `wheel-app` container image to the commit SHA, registers a new revision, updates the service, waits for `aws ecs wait services-stable`, and verifies the circuit breaker did not roll back. The GitHub OIDC deploy role (`aws_iam_role.github_deploy` in `terraform/iam.tf`) grants least-privilege ECR push, ECS deploy, and `iam:PassRole` scoped to `task` and `task_exec` only. Its action list is pinned exactly in `__tests__/infra/terraform-security.test.js`; change both together. Terraform-registered revisions point at the never-pushed `:bootstrap` tag, so never roll back to one (see README → Versioned releases). If the AWS account already has a GitHub OIDC provider, set `create_github_oidc_provider = false` in `terraform/terraform.tfvars`; `terraform.yml` doesn't forward a `TF_VAR_` repository variable for it.

## Layout and window sizes

- Pages must fit 320 CSS px wide (1280px at 400% zoom, WCAG 1.4.10) without scrolling sideways; `e2e/responsive.spec.js` checks every page at 320, 768, 1024 and 1440px. Wide data such as the capacity grid scrolls inside its own labelled, focusable region.
- Sizes scale with the window through the layout tokens in `:root` (`--page-pad`, `--panel-pad`, `--h1-size`, `--h2-size`, `--page-max`, `--tap-min`), not breakpoint overrides. Where a breakpoint is still needed, use 480px, 768px or 1024px.
- Grid minimums use `minmax(min(100%, Npx), 1fr)`, and grid value columns use `minmax(0, 1fr)` with `overflow-wrap: anywhere` for user data (see `.detail-grid`), so long emails and names wrap instead of widening the page.
- Don't set `maximumScale` or `userScalable` in `viewport` (`app/layout.js`): zoom must keep working.
- The phone menu (`components/Navigation.js`) has 44px rows, closes on Escape (focus returns to the button) and on page change, and its button carries `aria-expanded`/`aria-controls`. Keep the "Toggle menu" name: e2e's `openNav()` uses it.

## Accessibility

- Target: WCAG 2.2 AA in both themes. `docs/accessibility.md` holds the review, known gaps and how each criterion is checked; update it when a change affects one.
- Checks: `e2e/a11y.spec.js` runs axe on every page in both themes plus keyboard journeys. Add new pages to its lists, and new dialogs or menus to `__tests__/components/a11y.test.js`. `eslint-plugin-jsx-a11y`'s recommended rules run in `npm run lint`.
- Interactive things are `<button>`s, links or form controls. A `div` with `onClick` is only acceptable as a dialog backdrop, where Escape is the keyboard route. A clickable card that can't be a `<button>` (it holds block content) gets `role="button"`, `tabIndex={0}`, Enter/Space handling and `aria-pressed` when it's a selection.
- Every field has a label (`htmlFor`/`id`, or a wrapping `<label>`); groups use `fieldset`/`legend` or `role="group"` with `aria-labelledby`. Icon-only buttons get an `aria-label` that names the target ("Delete wheel Lunch"), and decorative icons get `aria-hidden="true"`. Don't add an `aria-label` that differs from visible text (WCAG 2.5.3): the name must start with what's on screen.
- Dialogs use `Modal` (`components/Modal.js`) or, for a custom layout, `useDialog(ref, onClose)` (`components/useDialog.js`) with `role="dialog"`, `aria-modal` and `aria-labelledby`.
- Results and errors are announced: errors with `role="alert"`; results and saved notices with `role="status"` placed on an element that is already in the page (use `.sr-only` for text only screen readers need).
- Every route sets a title. Client pages do it from a sibling `layout.js` (`export const metadata = { title: "…" }`); the root layout adds " · Wheely Useful Utils!". `__tests__/ui/page-titles.test.js` checks this.
- Filled accent surfaces with white text use `--accent-solid`, not `--accent`, so they keep 4.5:1 in dark mode.
- Session timeout (WCAG 2.2.1): `components/SessionTimeoutWarning.js` (in the root layout) warns two minutes before the session ends and extends it with `POST /api/auth/session`, or at the 12-hour limit with re-authentication (`confirmIdentity({ purpose: "session" })` from `useReauth()`). It reads the time left from `GET /api/auth/session`, which calls `getSession({ touch: "none" })` so the check never counts as activity. Don't poll `/api/auth/me` or other routes for this: they slide the idle timeout and would keep idle sessions alive.

## Auth and accounts

- Look users up only through `lib/users/identity.js` (`findUserByEmail`, `findUserByUsername`, `findUserByIdentifier`, `isKeyTaken`). Emails and usernames share the `EmailOrUsername` GSI key, and these helpers check the item's role, not just its key. Never take `Items[0]` from that index directly.
- Usernames must pass `usernameError()` (no `@`). Admin status comes only from `isAllowlistedAdmin()` (`ADMIN_EMAILS`), never from an email domain.
- Emailed secrets (verification, reset, invites) come from `newToken()` in `lib/tokens.js`; store only the hash and compare with `tokenMatchesHash()`.
- Hash passwords with `hashPassword()` (`lib/users/passwordHash.js`, bcrypt cost 12).
- Rate-limit keys and logged IPs come from `getClientIp(headers)` (`lib/clientIp.js`), which uses the ALB-appended rightmost `X-Forwarded-For` entry. Never use the leftmost entry: the client controls it.
- OAuth only signs in or links with `profile.emailVerified === true`. Linking a provider to an unverified account removes its password first. Mock OAuth never runs when `NODE_ENV=production`.
- Sessions are server-side (`lib/sessions/store.js`): the `session` cookie (`__Host-session` in production) holds an opaque token, and the Users table holds `SESSION#<sha256(token)>` with `EmailOrUsername = session#<userId>` so the existing GSI lists a user's sessions. `getSession()` reads the session and the user on every request, so `isAdmin`, `disabled` and revocation are always current. Sign users in only with `startSession()`, which also revokes the browser's previous session. Re-authentication (`markReauthenticated`) starts a new idle and 12-hour absolute window, and `POST /api/auth/reauth` re-sets the cookie with a fresh `Max-Age` and the SameSite it was created with (stored on the session as `sameSite`). Call `revokeAllSessions(userId)` whenever a password is set or reset, or an account is deleted or disabled.
- Sensitive actions (account deletion, admin grants, admin password resets, user deletion, and later SSO/SCIM/ownership changes) start with `const stepUp = requireRecentAuth(session); if (stepUp) return stepUp;`. On the client, call them with `fetchWithReauth` from `useReauth()` (`components/ReauthDialog.js`) and render its `reauthDialog`.
- MFA (`lib/mfa/`): factors live on the primary `USER#` item only (`mfaTotp`, `webauthnCredentials`, `mfaRecovery`, with `mfaVersion` as the condition key for every change). A sign-in that passes its first factor for an MFA user gets an `MFACHAL#` challenge and the `mfa_challenge` cookie, never a session; `POST /api/auth/mfa/verify` finishes it. Sessions record `mfa: true`, and `getSession()` only reports `isAdmin` for MFA sessions (`adminMfaRequired` otherwise). Step-up for MFA users needs the second factor too. Secrets such as TOTP seeds go through `lib/crypto/secretBox.js` (KMS `APP_KMS_KEY_ID` in production) with an encryption context naming the owner and purpose.
- Route tests that mock `@/lib/session` and hit a step-up route must keep the real `requireRecentAuth` (`...jest.requireActual("@/lib/session")`) and give the session a recent `authAt`.
- Limits that must hold across both tasks, or that key on an account rather than an IP, use `consumeSharedLimit(key, limit, windowMs)` (`lib/sharedRateLimit.js`, hashed `RATE#` items with TTL in the Users table). Sign-in is limited per IP (30) and per typed identifier (10) per 15 minutes; MFA verify and re-auth per user; reset and verification emails per address (3 per hour, silently).
- New passwords (signup, reset, invite accept, admin create/reset) must pass `isBreachedPassword()` (`lib/users/breachedPassword.js`, HIBP k-anonymity, fails open, off in Jest and e2e).
- Public auth endpoints must not reveal whether an account exists: use one reply for unknown and known users, and keep email-send failures out of the response.

## Feature registry

- `lib/featureRegistry.js` drives the dashboard cards. `status: "dev"` cards are hidden in production and show as non-clickable "Coming Soon" elsewhere.
- The donate entry has `pinnedLast: true`, so `getVisibleFeatures()` always lists it last. Add new features anywhere in the array.
- New icons must be added to `ICON_MAP` in `components/FeatureCard.js`, or the card falls back to the dice icon.

## Persistence checklist

A feature that stores data needs all of these:
1. Table name in `lib/dynamodb.js` and in the separate copy in `scripts/init-db.mjs` (with its `CreateTableCommand`). A GSI added to an existing table also needs an `ensureIndex(...)` call there, so older local tables get it.
2. Table in `terraform/dynamodb.tf` (PAY_PER_REQUEST, customer-managed KMS SSE, point-in-time recovery, deletion protection, `terraform fmt` spacing) and its ARN (plus `/index/*` for GSIs) in `terraform/iam.tf`. Check with `terraform fmt -check -recursive` and `terraform init -backend=false && terraform validate` in `terraform/`.
3. The table/GSI lists in `__tests__/infra/` (schema parity, cost, security, init-db tests).
4. Cleanup in both account-deletion routes: `app/api/auth/delete-account/route.js` and `app/api/admin/users/[userId]/route.js`. Org-owned items are left for the org lifecycle (they pass to the org owner), and both routes call `onUserDeleted(userId)` for shares.
5. If the items are shareable, the access fields and an adapter (see Sharing below), with `mutateAsset()` for every change.

## Team Capacity Planner

- `lib/capacity/` holds the pure, client-safe logic (dates, Sprints, working days, units, totals, ranges, aggregation, export tables, validation). Server-only modules are `store.js` (DynamoDB), `xlsx.js` (`write-excel-file`), `http.js`, `views.js` and `routeHelpers.js`.
- Calendar dates are `YYYY-MM-DD` strings handled as integer epoch days. Never build them from local-time `Date` objects or `toISOString()`; use `todayInZone(plan.timeZone)` for "today". Timestamps are UTC ISO strings.
- Table `WheelApp_CapacityPlans`, single `PK`:
  - `PLAN#<planId>` holds settings, `memberIds` (row order), `guests` (members without an account), `access` ({ userId: "edit" | "view" }) and `version`. It is the source of truth.
  - `PLANACCESS#<planId>#<userId>` items are a reverse index. They are the only items with a `userId` attribute, which keeps the `UserIdIndex` GSI sparse. A team member whose access is removed keeps an item with role `"member"`, so account deletion can find and remove their row and availability. Plan roles always come from the `PLAN#` item, never from these items.
  - `PLANAVAIL#<planId>#<memberId>` stores availability exceptions as `{ date: fractionOfDay }`; a missing date means a full day.
  - `PLANQUOTA#<userId>` enforces the 10-owned-plan limit inside transactions.
- Plan changes go through `mutatePlan()` in `store.js`, a version-checked transaction that retries on conflict. Keep access items in the same transaction as the plan change.
- Plans are also the access layer's `"plan"` asset type (registered at the bottom of `store.js`). Team, org and org-home grants are indexed in `WheelApp_Access`; user grants are not (`indexUsers: false`), they stay in `PLANACCESS#` items, which the adapter's `sideItems` keeps in step when the generic routes share, move or hand a plan over. Roles come from `roleOf(plan, userId, ctx)` with `ctx = await loadUserContext(userId)`; an org admin's `manage` counts as `edit`, so plan settings, deletion and transfer stay with `ownerId`.
- Org-owned plans still count toward their steward's quota. Account deletion skips them in its first pass (leaving the org hands them to the org owner) and runs `deleteAllCapacityData(userId, {}, { force: true })` again after `deleteAllOrgData`.

## Wheel show

- The server picks the winner (`/api/wheels/[id]/spin`); `components/WheelSpinner.js` only animates to it. Never let visuals decide the result.
- `lib/wheel/` holds pure, client-safe logic (`spinPhysics`, `wheelGeometry`, `showTimeline`, `hostQuotes`, `hostPoses`) plus the canvas renderers (`drawWheel`, `drawHost`). The component runs one `requestAnimationFrame` loop with per-frame state in refs, not React state.
- The page applies new category weights and the winner banner in `onSpinFinished`, after the wheel stops, so slices never change mid-spin.
- Hosts are data, not code: `public/hosts/index.json` (manifest) plus one `public/hosts/<id>.json` per host (`name`, `tagline`, `look`, `quotes`) and `shared-quotes.json`. `lib/wheel/hostConfig.js` loads and validates them (ids, hex colors, known head/outfit styles, same-site `.json` paths) and falls back to a built-in host, so bad data skips one host instead of breaking the page. Adding a host is a JSON change; only a new body shape needs a routine in `lib/wheel/drawHost.js` (`HEAD_STYLES`/`OUTFIT_STYLES`/`BASE_COLORS` are the contract).
- The chosen host id is saved in `localStorage` (`wheelHost`) and re-checked against the loaded list.
- Winner names are user data: render quotes as React text, never HTML.
- Wheels live in `lib/wheels/` (`store.js`, pure `validate.js`, `http.js` with `wheelRoute`) and are the access layer's `"wheel"` type (`shareMinRole: "manage"`: the owner, or an org admin for org wheels, shares; collaborators can't). Every write (categories, spins, sharing, deletion) is a version-checked `mutateAsset` transaction; spins re-pick on conflict. Anyone who can view a wheel can spin it.
- Legacy wheels have `collaborators`/`viewers` arrays and no `version`; `normalizeWheel()` (the adapter's `normalize`) reads them as an `access` map and the next change writes the new shape plus index rows. `scripts/migrate-sharing.mjs` converts the rest and must stay in step with `normalizeWheel` (a unit test checks). API responses still include `role`, `collaborators` and `viewers` for the page.

## Coin flip

- `lib/coinStore.js` stores one `COINCFG#<configId>` item per custom coin (the access layer's `"coin"` type, `shareMinRole: "manage"`), `COINPREFS#<userId>` (`activeId`) and `COINFLIP#HISTORY#<userId>` in `WheelApp_CoinFlip`, with the sparse `OwnerIdIndex` (only coin items have `ownerId`). The 5-coin limit counts owned coins only; shared coins can be tossed with (any role) and edited (edit and up).
- Legacy `COINFLIP#CONFIG#<userId>` items (all of a user's coins in one item) are split on first use by `migrateLegacy()`, in one transaction conditional on the item being unchanged. Coins weren't shareable before, so there is no batch migration.
- New coins always get server ids; a client-sent `id` only updates a coin the caller can edit (otherwise 404). Images are re-encoded unless already stored on a coin the caller can see (`lib/imageSanitize.js`: PNG/WebP in, 128x128 WebP out). `lib/coinHttp.js` (`coinRoute`) maps config errors to 400 and lost races to 409.
- `scripts/init-db.mjs` adds indexes that existing local tables are missing (`ensureIndex`); add new GSIs there as well as in the `CreateTableCommand`.

## Organizations

- `lib/orgs/` holds the store (`store.js`), pure validation (`validate.js`, client-safe) and route helpers (`http.js`: `orgRoute(req, label, handler, { body, stepUp })` and `auditOrg`). Shared transaction helpers (`transact`, `txPut`, `failedAt`, `queryIndex`, …) live in `lib/dynamo/tx.js`; use them for new versioned stores.
- Table `WheelApp_Orgs`, single `PK`. `ORG#<orgId>` is the source of truth (name, slug, ownerId, settings, memberCount, version, `deletedAt`/`purgeAfter` while soft-deleted). Side items: `ORGSLUG#`, `ORGQUOTA#<userId>` (5 owned orgs), `ORGMEMBER#<orgId>#<userId>` (role owner|admin|member), `ORGINVITE#<sha256(token)>`, `ORGJOINREQ#<orgId>#<userId>`, `ORGTRANSFER#<orgId>`. GSIs `OrgIdIndex` (orgId, PK) and sparse `OrgUserIndex` (userId, PK) both use PK as the range key, so one index serves several item types by prefix.
- Org changes go through `mutateOrg()` (version-checked transaction with retries); keep side items in the same transaction. Check membership with `requireMember(orgId, userId, minRole)`: non-members and deleted orgs get 404, members without the role get 403. Membership is always read live.
- Rules: only the owner changes roles or invites admins; admins remove members, only the owner removes admins; nobody removes the owner. Ownership moves only when the recipient accepts (`ORGTRANSFER#`, 7 days). Deleting is a 30-day soft delete; platform admins purge expired ones at `POST /api/admin/orgs/purge`.
- Promotion to admin, starting or accepting a transfer, deleting and restoring need a recent re-auth.
- Account deletion: owned orgs with other members need an `orgDecisions` entry (transfer or delete) before anything is deleted (409 `orgsRequiringDecision`); admin deletion forces a transfer to the longest-standing admin, else member.
- Teams (`lib/orgs/teams.js`) live in the same table: `TEAM#<teamId>`, `TEAMNAME#<orgId>#<lowername>` (unique name per org) and `TEAMMEMBER#<teamId>#<userId>` (role lead|member). Org admins manage every team; a lead adds and removes their team's members (not other leads). Removing someone from an org deletes their team memberships in the same transaction. `teamIdsForUser(orgId, userId)` is what access checks use. Teams with `scimManaged` are read-only in the app (409); SCIM calls the store with `{ scim: true }`.
- Validate role and body fields after the permission check, so outsiders always get 404 whatever they send.
- Every org route writes an `org.*` audit record under scope `org#<orgId>`; org admins read it at `GET /api/orgs/:orgId/audit`.
- `__tests__/security/tenant-isolation.test.js` calls every `app/api/orgs/[orgId]` route as an outsider; new org routes must answer 404 to non-members.

## Sharing (lib/access)

- Shareable assets carry `ownerId`, `orgId` (null = personal), `access {userId: view|edit}`, `teamAccess {teamId: role}`, `orgAccess`, `grantOrgId` (the one org those team/org grants refer to) and `version`. **Roles always come from the asset item and live memberships** (`effectiveRole(asset, userId, await loadUserContext(userId))`); never from the grants table.
- `WheelApp_Access` is only an index: `GRANT#<type>#<assetId>#<principalKey>` (USER#, TEAM#, ORG#, ORGHOME#) with `PrincipalIndex` (principalKey, assetKey) and sparse `OwnerOrgIndex`. Change assets through `mutateAsset(adapter, id, fn)`, which writes the index in the same version-checked transaction.
- Each asset type registers an adapter (`lib/access/adapters.js`: table, key, idOf, idPattern, name, limits, shareMinRole, canMove) and is imported from `lib/access/registry.js`. Generic routes: `GET/PUT /api/access/:type/:id`, `DELETE /api/access/:type/:id/:principalKey`, `POST /api/access/:type/:id/move` (step-up), `GET /api/access/shared?type=`.
- Rules: no granting above your own role; team/org grants only for orgs you're in and one org per asset; org-owned items follow the org's `externalSharing` ("none" by default), except team-sourced wheels (`source.type === "team"`), which can never be shared outside their org even when `externalSharing` is `"anyone"`; org admins get `manage` on their org's items, nothing on members' personal items. Lifecycle hooks (`lib/access/lifecycle.js`) run on member removal, team deletion, org purge and account deletion; feature-specific lifecycle handlers register via `registerLifecycleHandler(event, key, fn)` (currently `onTeamDeleted` and `beforeOrgPurge`), and `onMoveOut(asset)` transforms assets moved out of an org.
- Adapters may add `normalize(item)` (older stored shapes), `indexUsers: false` plus `sideItems(before, after, { system })` (types with their own index items, like plans' `PLANACCESS#` and wheels' system-managed `TEAMSOURCE#<teamId>`), `onMoveOut(asset)`, and `assetIdsForUser(userId)` (so lifecycle hooks find those grants). Items without a `version` have no index rows yet, so their first `mutateAsset` writes all of them. `loadUserContext(userId)` also exposes `teamRole(teamId)` from the already-read `TEAMMEMBER#` items.
- Both account-deletion routes call `onUserDeleted(userId)` after the feature clean-ups.
- Tests use the test-only "note" type in `__tests__/helpers/accessFixtures.js`.

## Usage metrics

- Table `WheelApp_Metrics`: `DAY#<YYYY-MM-DD>` with one number per metric, and `ACTIVE#<day>#<feature>#<hmac>` markers. No GSI. Later per-org items use `ORGDAY#<orgId>#<day>`. `WheelApp_Metrics` is advisory product telemetry only: never use it for billing, quotas, SLAs or any security decision.
- IAM is its own `task_metrics` policy (Put, Update, Get, BatchGet only); never add the table to `task_dynamodb`. The daily marker key comes from the KMS HMAC key `METRICS_HMAC_KEY_ID` (`task_kms_metrics`: `kms:GenerateMac` only) and is never stored.
- **Every new feature adds its metric ids to `METRICS`** (`lib/metricsCatalog.js`) and records them with `void recordMetric(metricId, { userId })` from `lib/metrics.js`. Rules: call it **without `await`**, **only after** `getSession()` succeeds (or account creation/sign-in completes) and the action succeeds — **never** on 4xx, 5xx or signed-out requests. `recordMetric` never throws or slows the route (300 ms `AbortController` deadline, errors caught and logged as `metrics_write_failed` with the metric id only, unknown ids throw in tests, fails closed in production without `METRICS_HMAC_KEY_ID`). `jestEnv.js` sets `METRICS_RECORDING=off`; route tests that check a metric mock `@/lib/metrics` or enable recording with `fakeDynamo`. `__tests__/api/metrics-instrumentation.test.js` statically checks that every metric id passed to `recordMetric` in `app/**` and `lib/**` exists in `METRICS`.
- Reading: `GET /api/admin/metrics?from&to` (MFA admins only, dates checked after that, at most 400 days, `no-store`, audit `admin.metrics_viewed`), the page `/settings/admin/metrics` and `npm run usage-report` all go through `readMetricDays` (`lib/metricsRead.js`, `BatchGetItem` on `DAY#` keys only) and the pure, client-safe `lib/metricsReport.js` (date checks, the `expiresAt` filter, 7/28-day totals, the allowlisted CSV, Markdown). The metric list itself is `lib/metricsCatalog.js` (re-exported by `lib/metrics.js`); these modules import each other with explicit `.js` paths and no `@/` alias so the script can load them with plain Node. `__tests__/security/metrics-security.test.js` covers the endpoint and the CSV.
- Distinct users: `HMAC(dailyKey, "<day>:<feature>:<userId>")`, 128 bits, as a conditional put on `ACTIVE#` (2-day TTL); a conditional-check failure is the normal "already counted" case. Never log the userId, the key or the marker, and never store the userId or the key (the marker is stored only as the `ACTIVE#` key).

## Audit trail

- Every security or admin action calls `recordAudit(req, { action, actorUserId, actorType, targetUserId, details })` (`lib/audit.js`). Actions must be in `ACTIONS`; admin actions use `actorType: "admin"` (scope `platform`), others land in `user#<id>`. `details` only keeps short ids, enums, numbers and booleans, never emails, tokens or typed text.
- `WheelApp_Audit` is append-only for the app (IAM allows only PutItem and Query). Admins read it at `GET /api/admin/audit`; users read their own at `GET /api/auth/activity`.
- `__tests__/security/audit-coverage.test.js` lists which routes must write which actions; add new privileged routes there.

## Monitoring

- `terraform/monitoring.tf` holds the CloudWatch alarms, SNS email topic and dashboard. New alarms must notify `local.alarm_actions` (alarm and OK) and be listed in the dashboard's alarm widget; `__tests__/infra/terraform-monitoring.test.js` checks both.
- Security events go through `logSecurityEvent(name, fields)` (`lib/securityLog.js`), which writes one JSON line. Every event name needs a log metric filter in `monitoring.tf`. Never log passwords, tokens or the identifiers people type in.
- Unexpected server failures go through `logError(event, error, fields)` (`lib/errorLog.js`), never bare `console.error` (a test fails if `app/api` or `lib` uses it). It writes one JSON line with `level: "error"`, a snake_case `event` for the call site, the error name/code, a truncated message with emails (raw and `%40`), Bearer tokens, and secret query params (`token=`/`code=`/`secret=`/`password=`/`*_token=`) redacted via `lib/logSanitize.js`, stack frames, and the request's sanitized `x-amzn-trace-id` (`traceId`, read from `fields.traceId` or `lib/traceContext.js` AsyncLocalStorage, never generated). Caller `fields` cannot override `level`, `event`, `at`, or inject `securityEvent`. The `app-errors` alarm counts these lines (`{ $.level = "error" }`), so one failed request counts once; unstructured Next.js output (e.g. bot probes) shows on the dashboard but doesn't alarm.
- Per-request logging and uncaught Next.js error capture: `instrumentation.js` `register()` installs `node:diagnostics_channel` HTTP server hooks (`lib/requestLog.js`) once at Node startup to emit one `console.info` JSON line per completed request (`type: "request"`, `level: "info"`, `at`, `method`, sanitized pathname-only `path`, plus `traceId`, `status`, `durationMs` when measured), skipping `GET /api/health` and never setting `securityEvent` or `level: "error"`. `onRequestError` routes uncaught Next.js/RSC/route errors to `logError("unhandled_request_error", ...)` with query strings stripped. `__tests__/security/request-logging.test.js` enforces the allowlist, redaction, trace-ID sanitization, and metric-filter non-collision rules.
- CloudWatch log groups (app, WAF and ECS events in `ecs.tf`, `waf.tf` and `monitoring.tf`) are encrypted at rest with the customer-managed `logs` KMS key in `terraform/kms.tf`. Every `aws_cloudwatch_log_group` must set `kms_key_id = aws_kms_key.logs.arn` and have its name added to `local.encrypted_log_group_names`, since the key policy allows only those exact group ARNs. Disabling or deleting that key stops log ingestion. `__tests__/infra/terraform-log-group-kms.test.js` checks all of this.

## Testing

- `npm test` runs Jest. Route tests import handlers directly and mock `@/lib/session`.
- `__tests__/helpers/fakeDynamo.js` is an in-memory DynamoDB that supports only the commands and condition expressions the app uses, and throws on anything else. Extend it when adding new expressions.
- Component tests need `/** @jest-environment jsdom */` and `import "@testing-library/jest-dom"` at the top.
- `DYNAMODB_INTEGRATION=1 npx jest __tests__/integration` runs the capacity, org, access and coin stores, the auth stores (sessions, shared rate limits, MFA conditions, audit index) and the migration scripts (`migrate-usernames`, `migrate-sharing`) against DynamoDB Local; CI runs it too (`docker compose up -d dynamodb-local && node scripts/init-db.mjs`). It only touches items it creates.
- `npm run test:coverage` (what CI runs) enforces the gates in `jest.config.js`: a global baseline, and 95% statements/lines/functions plus 85% branches for the security modules (`lib/sessions`, `lib/mfa`, `lib/crypto`, `lib/users`, `lib/oauth.js`, `lib/audit.js`, CSRF/CSP, rate limits, tokens), and similar gates for `lib/orgs`, `lib/dynamo`, `lib/access` and `lib/wheels`. New code in those modules needs tests that keep them up.
- Security regressions live in `__tests__/security/`, one suite per finding in the security plan (account takeover, enumeration, token storage, sessions, MFA bypass, CSRF, CSP, rate-limit bypass, audit coverage, tenant isolation, sharing escalation, spin authority, coin images). Write the failing attack first, then the fix.
- `__tests__/helpers/jestEnv.js` keeps Jest offline (the breached-password check is off).
- `npm run test:e2e` runs the Playwright specs in `e2e/` (Chromium, Firefox, WebKit, phone Chrome/Safari) against `next dev` on port 3100 and DynamoDB Local; see `e2e/README.md`. Use the `user` fixture for a fresh signed-in account per test, and the worker-scoped `mfaAdmin` fixture (`context.addCookies(mfaAdmin.cookies)`) for admin pages. Jest ignores `e2e/`. CI runs both suites.
- Change-based CI test selection: on PRs, `ci/select-tests.js` reads `ci/test-map.json` to skip Jest on docs-only PRs and select only impacted integration + Playwright specs for feature PRs; `main` pushes, `workflow_dispatch`, `ci:full`-labelled PRs, shared/core/CI changes, unmapped files, and errors always run the full suite. `__tests__/infra/ci-test-selection.test.js` fails if any `app/`, `components/`, or `lib/` file is unmapped; see `e2e/README.md` for how to add an area or force a full run.
