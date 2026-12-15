# Wheely Useful Utils! 🛠️

A modern, modular multi-tool web application built with **Next.js 16 (App Router)**, **React 19**, **Vanilla CSS (Glassmorphic dark design)**, and **AWS DynamoDB**.

Originally starting as a dynamic probability wheel spinner, the platform is architected to easily scale with new business and productivity tools through a central feature registry.

---

## Features & Capabilities

- 🎡 **Spin the Wheel**: Dynamic probability wheels with auto-adjusting odds for fair random selection, presented game-show style: a pixel-art host walks up and spins the wheel, marquee lights chase around the rim, and the wheel accelerates then slows to a stop. Pick the host (Ace, Fox or Chip) from a dropdown. Wheels can be shared with people, teams or a whole organization. See [Wheel Hosts](#wheel-hosts).
- 📋 **Random List Picker** *(Dev)*: Quick item picker for raffles, giveaways, and decision making.
- 👥 **Team Generator** *(Dev)*: Split rosters into balanced, randomized teams.
- 🪙 **Coin Flip**: 3D animated coin toss with customizable coins (presets, text, emoji, image faces), anti-alternation randomization, and persistent history. Custom coins can be shared with people, teams or a whole organization.
- 📅 **Team Capacity Planner**: Sprint-by-Sprint team availability in days, hours or story points, with sharing (people, teams or a whole organization), a combined multi-team view, and CSV/Excel export. See [Team Capacity Planner](#team-capacity-planner).
- 🏢 **Organizations & Teams**: Create or join organizations, organize members into teams, and share wheels, coins and capacity plans with a person, a team or everyone in the organization. See [Organizations and Sharing](#organizations-and-sharing).
- ☕ **Buy a Dev a Coffee**: Optional PayPal donation page with suggested amounts ($3 / $5 / $10 / $25). See [Donation Link](#donation-link-optional).
- 👤 **Account & Security**: Password and social sign-in (Google, Microsoft, GitHub), two-step verification (authenticator app, passkeys, recovery codes), server-side sessions you can review and revoke, a personal activity log, and an administration panel (`/settings/admin`) with a platform audit trail.
- 📱 **Mobile & Tablet Optimized**: Fully responsive glassmorphism interface with drawer navigation, adaptive grids, and touch-friendly controls.

---

## Architecture Overview

- **Feature Registry (`lib/featureRegistry.js`)**: Single source of truth defining available capabilities, routes, icons, and development statuses.
  - In development (`NODE_ENV !== "production"`), all features (including in-progress features with "Coming Soon" badges) are displayed on `/dashboard`.
  - In production, only completed `status: "live"` features are exposed.
  - Cards appear in registry order, except entries flagged `pinnedLast: true` (the donate card), which always appear last.
- **Routing**:
  - `/` — Public landing page
  - `/about`, `/privacy` — Public About page and Privacy Policy
  - `/dashboard` — Authenticated tool hub with dynamic feature cards
  - `/features/<id>` — Modular feature pages (e.g. `/features/wheel`, `/features/wheel/[id]`)
  - `/features/capacity-planner`, `/features/capacity-planner/[planId]`, `/features/capacity-planner/aggregate?ids=…` — Capacity planner list, plan grid, and combined view
  - `/login`, `/login/mfa`, `/signup`, `/verify`, `/forgot-password`, `/reset-password` — Sign-in, two-step verification and account recovery
  - `/settings` — User settings hub
  - `/settings/account` — Profile and account deletion (asks owners what happens to organizations with other members and capacity plans others can edit)
  - `/settings/security` — Two-step verification, passkeys, recovery codes, signed-in devices and recent activity
  - `/settings/organizations`, `/settings/organizations/[orgId]`, `/settings/organizations/[orgId]/teams/[teamId]` — Organizations, their members, invites, teams, settings and audit log
  - `/orgs/join?token=…` — Accept an organization invitation or join link
  - `/settings/admin` — Admin panel: users, email invites, the platform audit trail and purging deleted organizations
  - `/settings/admin/metrics` — Usage metrics for platform admins: 7- and 28-day totals and a CSV export
- **Data**: DynamoDB tables, each keyed by a single `PK` string:
  - `WheelApp_Users` — accounts, username pointers, sessions, two-step factors, shared rate-limit counters (`EmailOrUsernameIndex`)
  - `WheelApp_Wheels` — wheels (`OwnerIdIndex`)
  - `WheelApp_CoinFlip` — custom coins, coin preferences and toss history (`OwnerIdIndex`, coins only)
  - `WheelApp_CapacityPlans` — plans, availability and per-user access (`UserIdIndex`)
  - `WheelApp_Orgs` — organizations, members, invites, join requests, transfers and teams (`OrgIdIndex`, `OrgUserIndex`)
  - `WheelApp_Access` — an index of who each wheel, coin or plan is shared with (`PrincipalIndex`, `OwnerOrgIndex`); permissions are always read from the item itself
  - `WheelApp_Audit` — the append-only audit trail (`ScopeIndex` by platform, user or organization, then time)
  - `WheelApp_Metrics` — first-party usage counts: one `DAY#<date>` item per day with a number per metric, plus short-lived `ACTIVE#` markers for daily distinct users (no GSI, no user ids)

  Tables are defined in three places that must stay in sync: `lib/dynamodb.js`, `scripts/init-db.mjs` (local; it also adds indexes missing from older local tables) and `terraform/dynamodb.tf` (AWS); `__tests__/infra/` checks they match.
- **Design System**: Strict Vanilla CSS with CSS custom properties (`app/globals.css`) and glassmorphic panels. No external CSS frameworks.

For detailed developer and agent instructions, see [AGENTS.md](AGENTS.md).

---

## Adding a New Feature

1. **Register the feature** in `lib/featureRegistry.js`:
   ```javascript
   {
     id: "my-feature",
     name: "My Feature",
     description: "Describe what the tool does.",
     icon: "Wrench", // Lucide icon name
     href: "/features/my-feature",
     color: "#3b82f6",
     status: "dev", // "dev" for WIP, "live" for production
     requiredRole: null,
   }
   ```
2. **Register the icon** in `components/FeatureCard.js` (import from `lucide-react` and add to `ICON_MAP`).
3. **Create the page** at `app/features/<id>/page.js`.
4. The feature card will automatically appear on the `/dashboard`. Add new entries anywhere in the array — the donate card stays last regardless.

If the feature stores data, also:
- add its table to `lib/dynamodb.js`, `scripts/init-db.mjs`, `terraform/dynamodb.tf` and `terraform/iam.tf`, plus the table lists in `__tests__/infra/`;
- delete the user's data from both account-deletion routes (`app/api/auth/delete-account` and `app/api/admin/users/[userId]`);
- consider a rate-limit tier in `proxy.js`;
- add its usage metric ids to `METRICS` in `lib/metricsCatalog.js` and call `void recordMetric(id, { userId })` in the API routes after `getSession()` succeeds and the action completes.

If people should be able to share it, store the access fields on each item (`ownerId`, `orgId`, `access`, `teamAccess`, `orgAccess`, `grantOrgId`, `version`), register an adapter next to its store (the fields are described in `lib/access/adapters.js`) and import that store from `lib/access/registry.js`, and make every change through `mutateAsset()`. The generic `/api/access/<type>/<id>` routes then handle sharing; see [Organizations and Sharing](#organizations-and-sharing) and the Sharing notes in [AGENTS.md](AGENTS.md).

---

## Wheel Hosts

A **Host** dropdown under the wheel picks who spins it: **Ace** (pit-lane racing pundit; the default), **Fox** (ultra-marathon fox) and **Chip** (classic game show host). The choice is remembered in the browser and is locked while the wheel is spinning.

Hosts are plain JSON in `public/hosts/`. Edit a file and reload; no rebuild is needed.

```
public/hosts/
  index.json          which hosts exist, which is the default, and the shared quotes file
  shared-quotes.json  engineering/SDLC lines every host says
  ace.json            one self-contained file per host
  fox.json
  chip.json
```

**Add a host**
1. Copy `public/hosts/ace.json` to `public/hosts/<id>.json` (lowercase letters, digits and dashes).
2. Edit its `name`, `tagline`, `look` and `quotes`.
3. Add the id to `hosts` in `public/hosts/index.json`. Put it first, or set `default`, to make it the default.

**A host file**
```json
{
  "version": 1,
  "name": "Ace",
  "tagline": "Pit-lane pundit, ready to race",
  "look": {
    "head": "bald",
    "outfit": "racing",
    "colors": { "skin": "#f6d2b8", "suit": "#166534", "stripe": "#facc15" }
  },
  "quotes": { "result": ["{winner} takes the chequered flag! Brilliant!"] }
}
```

- `look.head`: `hair`, `bald` or `fox`. `look.outfit`: `suit`, `racing` or `trail`. These are the drawing styles built into `lib/wheel/drawHost.js`; a new body shape needs a small drawing routine added there.
- `look.colors` is optional and overrides the default palette. Values are hex colors like `#1a2b3c`. The key names are the `BASE_COLORS` in `lib/wheel/drawHost.js`, plus `sleeve`, `hand` and `shoeTrim`.
- `quotes` is layered on top of `shared-quotes.json`, so a host file only needs the lines it adds. Categories: `spinStart`, `waiting`, `slowing`, `result`, `repeatWinner` (same winner twice in a row), `idle` and `error`. Optional `bubbleMs` sets how long a bubble stays up.
- Placeholders: `{winner}` (the result), `{random}` (a random other slice), `{wheel}` (wheel name) and `{wins}` (the winner's win count). Unknown placeholders are removed, and a line is skipped when it needs a value that isn't available.
- Lines are plain text (max 120 characters), shown in random order without back-to-back repeats.

**Mistakes don't break the page.** A host with a bad name or style is skipped, an invalid color or unknown key is ignored, and the browser console says what was dropped (`Wheel hosts: fox.json: look.head must be one of: ...`). If no host file loads at all, a built-in classic host is used and the dropdown is hidden.

The server still picks the winner (`POST /api/wheels/:id/spin`); the host and animation only play out the result.

## Team Capacity Planner

Plan how much each team member can work in each Sprint, see the team's total, and combine teams for a cross-team view (`/features/capacity-planner`).

**Setting up a plan**
- Team name and **team time zone** (decides what "today" and the current Sprint are).
- **Units**: days, hours (with hours per day), or story points (with points per day, e.g. 2 points = 1 day).
- **Working weekdays** (default Mon–Fri), **Sprint length** (1–8 weeks) and the **Sprint 1 start date** (date picker). Sprints are numbered from the start date and can be renamed inline.
- Each user can own up to **10 plans**.

**Using the grid**
- Rows are team members, columns are Sprints, with a team total row and a total column for the selected range.
- Select a cell to edit that person's working days in 0.25-day steps (shown in the plan's units); **Accept** saves, **Discard** cancels. Everyone defaults to full availability.
- Choose the range with From/To dates or presets (3 months, 6 months, 52 weeks — the maximum). The "N Sprints in view" summary and a brief highlight on the grid confirm each change; the grid scrolls sideways.

**Team members and sharing** (Configure)
- Team members can be app users (they get edit access automatically) or **people without an account**, added by name. Those rows are filled in by editors, can be renamed, and can later be **linked to an account** — the row and its availability move to that user.
- Share with other users as **Can edit** or **Read only**. Editors can change availability, rename Sprints, and manage team members and sharing. Only the owner changes core settings, transfers ownership or deletes the plan.
- Plans can also be shared with a **team** or a **whole organization**, or moved into an organization (through the sharing API for now; the sharing dialog is coming). Access through a team or organization ends as soon as someone leaves it. Organization admins can edit their organization's plans, but settings, deletion and transfer stay with the owner. A plan owner who leaves the organization hands its plans to the organization's owner.

**Combined view** — tick several plans (up to 10) and choose *View combined*. Teams with the same Sprint cadence line up by Sprint; otherwise columns are calendar weeks. A toggle above the table shows capacity in **Source units** (each team's own units, with a separate total per unit), **Days**, or **Hours** (using each plan's hours per day, 8 by default); when values are converted, each team's original units are shown underneath. The choice is kept in the page URL.

**Export** — CSV (Sprint summary or daily detail) or Excel (Summary and Daily sheets; totals are `SUM` formulas that recalculate when edited offline). Anyone with access can export. Names that look like formulas are neutralized.

**Account deletion** — owned plans that nobody else can edit are deleted with the account. If others can edit a plan, the owner must choose to transfer it to one of them (it is kept) or delete it for everyone. When an admin deletes a user, that user's plans are deleted. Plans that belong to an organization pass to the organization's owner instead.

**How data is stored** — timestamps are UTC (ISO-8601). Availability is stored per calendar date in the team's time zone, and only days that differ from full availability are saved, as a fraction of a day, so changing units never alters data. Plans live in the `WheelApp_CapacityPlans` table (sparse `UserIdIndex` GSI for plans shared with a person); team and organization shares are indexed in `WheelApp_Access`.

**Code map** — shared logic and data access in `lib/capacity/`, API routes in `app/api/capacity-plans/`, pages in `app/features/capacity-planner/`, UI components in `components/capacity/`.

## Organizations and Sharing

**Organizations** — users can create organizations (up to 5 each) or join several, under **Settings → Organizations**. Owners and admins invite people by email (single use, bound to that address) or with a join link (limited uses and expiry), and can let people request to join by short name. Only the owner changes roles or invites admins; ownership moves to another member only when they accept. Promoting an admin, transferring ownership, deleting and restoring need a recent sign-in. Deleting an organization hides it from members at once and can be undone by the owner for 30 days; platform admins then purge it from the admin page. Each organization has its own audit log for its admins.

**Teams** — organization admins create teams and appoint team leads, who can add and remove their team's members. Removing someone from the organization removes them from its teams.

**Sharing** — wheels, custom coins and capacity plans can be shared with:
- a **person**, by exact email or username (*view* or *edit*);
- a **team** in one of your organizations;
- **everyone** in one of your organizations.

Rules:
- Nobody can give more access than they have. Wheels and coins are shared by their owner (or an organization admin); anyone who can edit a plan can share it.
- Team and organization grants count only while the person is a member, so leaving an organization removes that access at once.
- Each item can be shared with the teams of one organization at a time.
- Items can be **moved into an organization** by their owner (this needs a recent sign-in). Organization admins then manage them, and they can only be shared with people outside the organization if its **External sharing** setting allows it (off by default).
- When the person who looks after an organization's items leaves, the items pass to the organization's owner. When an organization is purged, its items become personal items of whoever looked after them.

The generic sharing API is `GET/PUT /api/access/<type>/<id>`, `DELETE /api/access/<type>/<id>/<principal>`, `POST /api/access/<type>/<id>/move` and `GET /api/access/shared?type=` (types: `wheel`, `coin`, `plan`). A sharing dialog for teams and organizations is coming; until then the wheel and plan pages share with people only.

---

## Local Development (Docker)

```bash
# Start Next.js (port 3000) & local DynamoDB (port 8000) + auto-init tables.
# Needs no `npm install` on the host: init-db runs from the image's deps stage.
docker compose up --build -d

# View local logs (including console-printed email invites)
docker compose logs web -f

# Shut down the stack
docker compose down
```

## Local Development (Host Machine)

Requires Node 24 (as in the Dockerfile and CI) and local `.env.local` configuration:
```env
NODE_ENV=development
AWS_REGION=us-west-2
AWS_ACCESS_KEY_ID=fakeMyKeyId
AWS_SECRET_ACCESS_KEY=fakeSecretAccessKey
DYNAMODB_ENDPOINT=http://localhost:8000
OAUTH_MOCK=true
DONATION_URL=https://paypal.me/your-name   # optional, see below
```

Commands:
```bash
npm install            # Install dependencies
npm run dev            # Start Next.js dev server (http://localhost:3000)
npm run build          # Build production application
npm test               # Run the Jest suite
npm run test:coverage  # Jest with the coverage gates CI enforces (jest.config.js)
npm run lint           # Run ESLint check
npm run test:e2e       # Playwright browser tests (see e2e/README.md)
npm run usage-report   # 7/28-day usage metrics as Markdown (see Usage metrics)

# Stores, migrations and scripts against local DynamoDB (port 8000)
docker compose up -d dynamodb-local && node scripts/init-db.mjs
DYNAMODB_INTEGRATION=1 npx jest __tests__/integration
```

Terraform (1.6 or later) is only needed to check infrastructure changes locally; CI runs the same checks. On macOS: `brew install hashicorp/tap/terraform`, then:
```bash
cd terraform
terraform fmt -check -recursive
terraform init -backend=false && terraform validate   # doesn't touch remote state
```

---

## AWS Deployment

Production deployment on ECS Fargate, ALB, and DynamoDB. Infrastructure configurations are maintained in [terraform/](terraform).

### Versioned releases and rolling back a release

Every production build is tagged with its full Git commit SHA in the immutable `wheel-app` ECR repository (Buildx layer cache lives in a separate mutable `wheel-app-buildcache` repository, and ECR keeps the last 10 tagged release images). Terraform owns the ECS task definition template (environment variables, secrets, CPU/memory, IAM roles) with `skip_destroy = true`, while `aws_ecs_service.app` ignores `task_definition` changes (`lifecycle { ignore_changes = [task_definition] }`). On each deploy, [deploy.yml](.github/workflows/deploy.yml) pushes `<sha>`, registers a new task definition revision pointing to that commit SHA, updates the service, and waits for `aws ecs wait services-stable`. A later `terraform apply` never rolls production back to an older image, and Fargate Spot replacements always pull the exact same immutable image digest.

**Check which commit is currently running:**
```bash
TASK_DEF=$(aws ecs describe-services --cluster wheel-app --services wheel-app \
  --query 'services[0].taskDefinition' --output text)
aws ecs describe-task-definition --task-definition "$TASK_DEF" \
  --query 'taskDefinition.containerDefinitions[0].image' --output text
```

**Roll back to a previous commit SHA without rebuilding** (keeps the latest task definition template — env vars, secrets, sizing — and swaps only the image):
```bash
TARGET_SHA="<previous-40-char-commit-sha>"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
REGION="${AWS_DEFAULT_REGION:-us-west-2}"
IMAGE_URI="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com/wheel-app:${TARGET_SHA}"

aws ecs describe-task-definition --task-definition wheel-app --query 'taskDefinition' --output json \
  | jq --arg IMAGE "$IMAGE_URI" '
      del(.taskDefinitionArn, .revision, .status, .requiresAttributes, .compatibilities, .registeredAt, .registeredBy, .deregisteredAt)
      | .containerDefinitions |= map(if .name == "wheel-app" then .image = $IMAGE else . end)
    ' > /tmp/rollback-task-def.json

REV_ARN=$(aws ecs register-task-definition --cli-input-json file:///tmp/rollback-task-def.json \
  --query 'taskDefinition.taskDefinitionArn' --output text)
aws ecs update-service --cluster wheel-app --service wheel-app --task-definition "$REV_ARN"
aws ecs wait services-stable --cluster wheel-app --service wheel-app
```

If nothing in the task definition template changed since the previous release, you can also roll straight back to its existing revision number (`aws ecs list-task-definitions --family-prefix wheel-app --sort DESC --max-items 10`).

> **Skip `:bootstrap` revisions.** Every `terraform apply` that changes the task definition template (env vars, secrets, CPU/memory) registers a revision whose image is `wheel-app:bootstrap`, a tag that is never pushed. The service ignores those revisions, but they still appear in the list above. Deploying one fails with `CannotPullContainerError` and the circuit breaker rolls back. Check a candidate's image first, and only use a revision whose image ends in a 40-character commit SHA:
> ```bash
> aws ecs describe-task-definition --task-definition wheel-app:<REVISION> \
>   --query 'taskDefinition.containerDefinitions[0].image' --output text
> ```

```bash
aws ecs update-service --cluster wheel-app --service wheel-app --task-definition wheel-app:<REVISION>
aws ecs wait services-stable --cluster wheel-app --service wheel-app
```

### GitHub OIDC deploy role

Terraform creates `wheel-app-github-deploy-role`, which `deploy.yml` assumes through GitHub OIDC from the `production` environment only (Terraform output `github_deploy_role_arn`). Until the `AWS_DEPLOY_ROLE_ARN` repository variable is set to that ARN, `deploy.yml` uses the `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` secrets instead; once it is set, the static keys are no longer used by the deploy job.

- **Existing OIDC provider:** by default Terraform creates the account's `token.actions.githubusercontent.com` OIDC provider (`create_github_oidc_provider = true`). If the account already has one, `terraform apply` fails with `EntityAlreadyExists`. Set `create_github_oidc_provider = false` in `terraform/terraform.tfvars` and commit it. A `TF_VAR_create_github_oidc_provider` repository variable is **not** picked up, because `terraform.yml` only forwards an explicit list of `TF_VAR_*` values.
- **Another protected branch:** the `production` environment allows all protected branches. If another protected branch (e.g. `staging`) is added, restrict the environment's deployment branch rule to `main`, or that branch could assume the deploy role.

### Sign-in providers and account rules

- **Admins** come only from the `ADMIN_EMAILS` allowlist (comma-separated). With it unset, no account is made an admin automatically.
- **Social sign-in** only trusts an email address the provider has verified. Google and Microsoft identities come from signed OpenID Connect ID tokens (PKCE and nonce); GitHub uses the primary, verified address.
- **Microsoft (Entra ID):** in the app registration, open **Token configuration → Add optional claim → ID** and add `email` and `xms_edov`. Without `xms_edov`, work and school accounts are refused with "Your provider hasn't verified that email address", because a tenant admin can set a work account's email to any value. Personal Microsoft accounts work either way.
- **Usernames** are 3-32 characters (`a-z`, `0-9`, `.`, `_`, `-`) and can't contain `@`. After deploying this rule, run `node scripts/migrate-usernames.mjs` (dry run) and then `--apply` to rename older usernames that break it, and tell the users it lists.
- **Sessions** are stored server-side, so signing out, a password change or account deletion ends them everywhere at once, and users can review and sign out other devices under **Settings → Security**. They end after `SESSION_IDLE_MINUTES` (default 30) without activity and after `SESSION_MAX_HOURS` (default 12) in total. Deleting your account, granting admin, setting someone's password and deleting a user need a sign-in within the last 10 minutes; the app asks for the password (or a provider sign-in) when that's stale. `JWT_SECRET` is no longer used and can be removed from Secrets Manager once this is deployed.
- **Two-step verification:** users can add an authenticator app (with 10 single-use recovery codes) and passkeys under **Settings → Security**; sign-in then asks for the second step after the password or provider. Platform admins only get admin rights in sessions that passed two-step verification. TOTP seeds are encrypted with the KMS key in `terraform/kms.tf` (`APP_KMS_KEY_ID`); locally a development key is used, or `LOCAL_SECRET_KEY` (32 bytes, base64).
- **Request protection:** state-changing requests from another site are refused (Origin / Sec-Fetch-Site check in `proxy.js`), pages get a per-request nonce Content-Security-Policy with no inline or eval'd script in production, and sign-in is limited per IP and per account across both tasks. Scanner probe paths (`.php`, `/.git`, `/wp-login`, and the like) get an immediate empty 404 from `proxy.js`, placed after the global rate limiter so a probe flood still trips it and its `rate_limited` log. New passwords are checked against known breaches through the Have I Been Pwned range API, which only ever receives the first 5 characters of the password's SHA-1 hash; set `BREACHED_PASSWORD_CHECK=off` to skip it offline.
- **Unverified signups** are deleted by DynamoDB TTL (`expiresAt`) after 7 days. Verification, reset and invite links are stored only as SHA-256 hashes, so links emailed before this change stop working; users can request new ones.

### Upgrading an existing deployment

Run these once after deploying the organizations and sharing release:
- **Usernames:** `node scripts/migrate-usernames.mjs` (dry run), then `--apply`, as described above.
- **Wheels:** older wheels (with `collaborators`/`viewers` lists) keep working and convert themselves on their next change. Run `node scripts/migrate-sharing.mjs` (dry run), then `--apply`, to convert the rest so they appear in shared lists. It is safe to run more than once.
- **Coins:** nothing to run. Each user's coins are split into one item per coin the first time they open Coin Flip; Terraform adds the coin table's `OwnerIdIndex` in place.
- **Plans and organizations:** nothing to run; new tables (`WheelApp_Orgs`, `WheelApp_Access`) are created by Terraform.

Both scripts read `AWS_REGION` (and `DYNAMODB_ENDPOINT` for a local database) and print a JSON report.

### Security and compliance infrastructure

[terraform/kms.tf](terraform/kms.tf), [terraform/waf.tf](terraform/waf.tf) and [terraform/audit.tf](terraform/audit.tf) add the controls SOC 2 / ISO 27001 customers expect:

- **DynamoDB:** every table has point-in-time recovery (35 days), deletion protection and encryption with a customer-managed KMS key (rotated yearly). Switching a table to the new key happens in place on the next apply. Deletion protection means `terraform destroy` needs `deletion_protection_enabled = false` applied first.
- **AWS WAF** on the load balancer: AWS managed rules (common attacks, known bad inputs, IP reputation) plus per-IP rate limits (`waf_auth_requests_per_5min`, `waf_requests_per_5min`). Blocked requests are logged for a year.
- **CloudTrail** (multi-region, log file validation, Users-table writes as data events) into an S3 bucket with Object Lock in COMPLIANCE mode for a year, and **GuardDuty**. If your AWS organisation already runs these centrally, set `enable_cloudtrail = false` / `enable_guardduty = false` (GuardDuty allows one detector per account and region).
- **ALB access logs** to a private S3 bucket, kept a year; the ALB drops malformed headers.
- **Log retention and encryption:** all CloudWatch log groups keep a year and are encrypted at rest with the customer-managed `logs` KMS key ([terraform/kms.tf](terraform/kms.tf)); new log groups must set `kms_key_id`, and disabling that key stops log ingestion.
- **Usage metrics:** a non-exportable KMS `HMAC_256` key (`METRICS_HMAC_KEY_ID`) derives each day's marker key, so no secret key material is stored in the metrics table or its backups; recomputing a marker for a known account needs audited `kms:GenerateMac` access. Markers live about 2 days plus TTL lag, and up to 35 days more in point-in-time backups (about 40 days in all). The task may only `kms:GenerateMac` with it (`task_kms_metrics`) and only Put/Update/Get/BatchGet on `WheelApp_Metrics` (`task_metrics`). KMS can't rotate HMAC keys.

Rough added cost at this app's traffic: WAF about $10/month (web ACL, 5 rules, requests), GuardDuty a few dollars, four KMS keys $4 (including the metrics HMAC key), CloudTrail data events and S3 storage under $1.

### Usage metrics

The API routes record aggregate, first-party daily action counts and daily active-user counts for wheels, coin flip, the capacity planner, organizations/teams and accounts (see `METRICS` in `lib/metricsCatalog.js`). Counts are written server-side only after a request succeeds; no cookies, third parties or per-person history are used.

**Reading metrics in the app:** platform admins (MFA sessions only) open **Settings → Administration → Usage metrics** (`/settings/admin/metrics`, backed by `GET /api/admin/metrics?from=YYYY-MM-DD&to=YYYY-MM-DD`) to see 7-day and 28-day totals per metric alongside the prior period and percentage change, or download daily counts for up to 400 days as CSV. Each view writes an `admin.metrics_viewed` audit record. Active users (`active.<feature>`) are summed per UTC day, so 7- and 28-day figures are user-days rather than distinct people across the window.

**Weekly product report (`scripts/usage-report.mjs`):** for a regular product review, a platform admin runs the report script with their own AWS credentials (`dynamodb:BatchGetItem` on `WheelApp_Metrics`) and shares the Markdown output:

```bash
AWS_REGION=us-west-2 npm run usage-report                       # ends today (UTC)
AWS_REGION=us-west-2 npm run usage-report -- --end 2026-12-07   # ends on a specific UTC day
DYNAMODB_ENDPOINT=http://localhost:8000 npm run usage-report    # against local DynamoDB
```

Both the admin page and `scripts/usage-report.mjs` read only `DAY#` items and skip any past their `expiresAt`.

### Monitoring and alerts

[terraform/monitoring.tf](terraform/monitoring.tf) sets up CloudWatch alarms, email notifications and a `wheel-app-operations` dashboard (its link is the `dashboard_url` Terraform output).

| Area | Alarms |
|---|---|
| Availability | external uptime (Route 53 health check), certificate expiry, no healthy tasks, unhealthy task, load balancer 5xx, app 5xx rate, app error logs |
| Latency and scaling | p95 response time, request spike, task CPU, task memory, frequent Spot interruptions |
| Security and abuse | rate-limited clients (DDoS, scraping), failed logins (credential stuffing), throttled sign-ins (password spraying), blocked cross-site requests, 4xx spike (scanning), WAF auth-rate blocks, WAF blocked-request spike (scanning), any admin role change, audit write failures |
| Email | send volume spike (signup/reset spam), SES bounce rate, SES complaint rate |
| Database | DynamoDB throttling across all tables |

It also emails when a task crashes or fails to start, and when a deployment fails and is rolled back. Fargate Spot interruptions are not emailed one by one: ECS replaces the task and `no-healthy-targets` fires if it can't. Every stopped task, with its reason, is logged to `/aws/events/wheel-app-ecs`, and the `spot-interruptions` alarm fires if there are more than 6 in 24 hours.

**External uptime:** a Route 53 health check requests `https://<domain>/api/health` every 30 s from outside AWS, so broken DNS, an expired certificate or an ALB that stops routing fires the `external-uptime` alarm even though every other alarm watches metrics from inside AWS. Route 53 publishes `HealthCheckStatus` only in us-east-1, and an alarm can notify only a topic in its own region, so that alarm — and the `wheel-app-alerts-use1` SNS topic it emails — live there. Its topic policy grants `sns:Publish` to CloudWatch only, pinned to the exact alarm ARN and account, and denies any publish not over TLS. A companion `certificate-expiry` alarm fires in the app region when the ACM certificate has fewer than 30 days left; ACM stops publishing `DaysToExpiry` once a certificate expires, so missing data alarms there too. Both alarms show on the operations dashboard (alarm widgets take full ARNs, so the us-east-1 alarm appears alongside the app-region ones).

**Runbook — one-time human action after the first apply:** the us-east-1 topic's email subscription needs its own confirmation, separate from the app-region one, and an unconfirmed subscription silently drops alarms. After the first apply: (1) open the "Amazon SNS Subscriptions" confirmation email sent to `ALARM_EMAIL` and confirm it; (2) verify the subscription is confirmed with `aws sns list-subscriptions-by-topic --topic-arn <the wheel-app-alerts-use1 ARN> --region us-east-1` — its `SubscriptionArn` reads `"PendingConfirmation"` until it is confirmed and a full subscription ARN afterwards (for a single subscription, `aws sns get-subscription-attributes --subscription-arn <that ARN> --region us-east-1` should show `"PendingConfirmation": "false"`). Also verify zero Route 53 blocks in the `aws-waf-logs-wheel-app` log group after a few days (the health checkers send ~2 requests per 5 min from AWS ranges, far under the WAF `rate-all` limit; if a managed rule ever false-positives, scope any exception strictly to `GET /api/health` from AWS's Route 53 checker IPs — never a `User-Agent` bypass).

**Turning on email alerts:** add a repository secret `ALARM_EMAIL` (**Settings → Secrets and variables → Actions**). The Terraform workflow passes it as `TF_VAR_alarm_email`. After the next apply, AWS emails that address a confirmation link; alerts only arrive once it is confirmed. Without the secret, the alarms still exist and show on the dashboard, but nobody is emailed. The us-east-1 subscription (above) uses the same secret and needs the same kind of confirmation.

**Tuning:** `alarm_latency_p95_seconds`, `alarm_requests_per_5min` and `alarm_ses_sends_per_hour` are Terraform variables; other thresholds are in `locals.alarm` in `monitoring.tf`. The security alarms count JSON lines the app logs through `lib/securityLog.js`. Two alarms watch the WAF itself (`AWS/WAFV2` `BlockedRequests`): `waf-auth-rate-blocked` fires at 25 blocks per 5 minutes on the auth rate rule, and `waf-blocked-spike` at 300 per 5 minutes across all rules — an interim number to re-tune from the 7-day WAF baseline. The dashboard's WAF widgets show blocked requests by rule and the top blocked URIs and client IPs from the WAF log group (BLOCK actions only). The app-errors alarm counts one JSON line per failed request, logged through `lib/errorLog.js` (`level = "error"`); other log lines containing "error" appear in the dashboard's "Unstructured error lines" widget but don't alarm.

**Request logs and 5xx trace correlation:** Every completed HTTP request (except `GET /api/health`) emits one JSON line on stdout via `console.info` from `instrumentation.js` / `lib/requestLog.js`:

```json
{"level":"info","type":"request","at":"2026-12-11T16:40:00.123Z","method":"POST","path":"/api/wheels/w1/spin","traceId":"Root=1-67890abc-1234567890abcdef12345678","status":200,"durationMs":42}
```

Fields come strictly from that allowlist (`path` drops query strings/fragments, redacts raw and `%40` emails, and truncates to 256 chars; no headers, cookies, client IP, or user IDs are logged; `level` is always `"info"` so 5xx request lines never double-count `AppErrors`). Uncaught Next.js/RSC/route errors are routed by `instrumentation.js` `onRequestError` to `logError("unhandled_request_error", ...)`. When a request carries the ALB's `x-amzn-trace-id` header, the sanitized `traceId` is attached to the request line and to every `logError()` line for that request (see [docs/design/request-logging.md](docs/design/request-logging.md)).

To correlate a 5xx between CloudWatch Logs (`/ecs/wheel-app`) and ALB access logs (`s3://wheel-app-alb-logs-<account>/alb/AWSLogs/<account>/elasticloadbalancing/<region>/<YYYY>/<MM>/<DD>/`):

1. Query `/ecs/wheel-app` in CloudWatch Logs Insights for the failing request or error to get its `traceId`:
   ```sql
   fields @timestamp, level, type, event, method, path, status, durationMs, traceId, errorName, message
   | filter (type = 'request' and status >= 500) or level = 'error'
   | sort @timestamp desc
   | limit 50
   ```
2. Filter `/ecs/wheel-app` by `traceId = '<Root=...>'` to view the request line and all `logError` / `unhandled_request_error` lines from that request together.
3. Search the matching UTC hour's ALB access log in `wheel-app-alb-logs-<account>` for the same `Root=...` string in the `trace_id` column to see the client IP, target IP, ALB vs target status codes, and proxy/target latency breakdown.

**Cost:** roughly $8.50/month (about $3.70 for the 25 alarms, since metric-math alarms are billed per metric they read, about $1.50 for the Route 53 health check — basic fee plus the HTTPS optional feature — and $3.30 for 11 log-based metrics, plus small log and event charges). The dashboard is free within the first 3 per account.

---

## Donation Link (Optional)

The **Buy a Dev a Coffee** card (`/features/donate`) links to your own PayPal account. Forks should set their own link; if none is set, the page shows "Donations are not configured for this deployment".

**Accepted values** — `https` links on `paypal.me` or `paypal.com` only (anything else is rejected for safety):
- `https://paypal.me/your-name` — the chosen amount is appended automatically (e.g. `.../10USD`)
- `https://www.paypal.com/donate/?hosted_button_id=XXXX` — used as-is (amount chosen on PayPal)

**Local development:** add `DONATION_URL=https://paypal.me/your-name` to `.env.local` and restart the dev server.

**Docker Compose:** export it in your shell (or put it in a `.env` file next to `docker-compose.yml`) before starting the stack: `DONATION_URL=https://paypal.me/your-name docker compose up --build -d`.

**AWS deployment (GitHub Actions + Terraform):**
1. In your repo go to **Settings → Secrets and variables → Actions → New repository secret**.
2. Create a secret named `DONATION_URL` with your PayPal link.
3. The [Terraform workflow](.github/workflows/terraform.yml) passes it as `TF_VAR_donation_url`, which sets the `donation_url` Terraform variable and the container's `DONATION_URL` environment variable.

Running Terraform manually: `export TF_VAR_donation_url="https://paypal.me/your-name"` (or set `donation_url` in a `.tfvars` file).

The link is read at runtime, so changing it only needs a redeploy, not a rebuild. To hide the card entirely, set the donate entry's `status` to `"dev"` in `lib/featureRegistry.js`.
