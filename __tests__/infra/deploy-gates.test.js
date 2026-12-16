/**
 * Release gates for the workflow_run chain: tests → Terraform → ECS deploy.
 *
 * Regressions from 2026-11-23:
 * - #61's passing test run started Terraform, which checked out the tip of
 *   main (by then #63, whose tests later failed), applied it and deployed it.
 * - #63's test run then started a second Terraform run while the first was
 *   still applying, and it failed on the state lock.
 */
const fs = require('fs')
const path = require('path')

const read = (file) => fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8')
const { stripLineComments } = require('./helpers/tfHelper')

/** The step named `name` (up to the next `- name:` at the same indent). */
function step(yaml, name) {
  const start = yaml.indexOf(`- name: ${name}\n`)
  if (start < 0) return ''
  const next = yaml.indexOf('\n    - name: ', start + 1)
  return yaml.slice(start, next < 0 ? undefined : next)
}

/** The block of top-level key `name` (up to the next top-level key). */
function topLevel(yaml, name) {
  const match = yaml.match(new RegExp(`^${name}:\\n((?:[ \\t]+.*\\n|\\s*\\n)*)`, 'm'))
  return match ? match[1] : ''
}

/** The folded `if: >-` expression (or single-line `if:`) of the first job. */
function jobIf(yaml) {
  const jobs = topLevel(yaml, 'jobs')
  const folded = jobs.match(/^ {4}if: >-\n((?: {6}.*\n)+)/m)
  if (folded) return folded[1].split('\n').map((l) => l.trim()).filter(Boolean).join(' ')
  return jobs.match(/^ {4}if: (.*)$/m)?.[1] ?? ''
}

/** The `ref:` passed to actions/checkout. */
function checkoutRef(yaml) {
  return yaml.match(/uses: actions\/checkout@v\d+\n\s+with:\n(?:\s+#.*\n)*\s+ref: (.*)/)?.[1]?.trim()
}

describe('release gates', () => {
  const terraform = read('.github/workflows/terraform.yml')
  const deploy = read('.github/workflows/deploy.yml')

  describe('Terraform workflow', () => {
    it('runs one at a time and never cancels an apply in progress', () => {
      const concurrency = topLevel(terraform, 'concurrency')
      expect(concurrency).toMatch(/group: terraform-production/)
      expect(concurrency).toMatch(/cancel-in-progress: false/)
    })

    it('only runs for a passing test run of the commit that is still the tip of main', () => {
      expect(jobIf(terraform)).toBe(
        "github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.head_sha == github.sha"
      )
    })

    it('checks out the tested commit, not whatever main points to', () => {
      expect(checkoutRef(terraform)).toBe('${{ github.event.workflow_run.head_sha }}')
    })

    it('is started by the test workflow on the release branch', () => {
      // This repository deploys only from `release`; forks that deploy from
      // `main` change this trigger (and deploy.yml's) together.
      expect(terraform).toMatch(/workflows: \["NPM Test Suites Execution"\]/)
      expect(terraform).toMatch(/branches: \[release\]/)
    })
  })

  describe('ECS deploy workflow', () => {
    it('runs one at a time', () => {
      const concurrency = topLevel(deploy, 'concurrency')
      expect(concurrency).toMatch(/group: deploy-production/)
      expect(concurrency).toMatch(/cancel-in-progress: false/)
    })

    it('only follows a successful Terraform run (a skipped one deploys nothing)', () => {
      expect(jobIf(deploy)).toBe(
        "github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'success'"
      )
    })

    it('builds the commit Terraform applied, or main when run by hand', () => {
      expect(checkoutRef(deploy)).toBe('${{ github.event.workflow_run.head_sha || github.sha }}')
    })

    it('tags images with the commit SHA (never latest) and deploys a registered task definition revision', () => {
      // Never push or deploy the mutable `latest` tag
      expect(deploy).not.toMatch(/:latest\b/)
      expect(deploy).not.toMatch(/IMAGE_TAG:\s*latest\b/)
      expect(deploy).not.toContain('--force-new-deployment')

      // Tags with the checked-out commit SHA (falling back to github.sha)
      expect(deploy).toMatch(/IMAGE_TAG:\s*\$\{\{\s*github\.event\.workflow_run\.head_sha \|\| github\.sha\s*\}\}/)
      expect(deploy).toContain('tags: ${{ steps.login-ecr.outputs.registry }}/${{ env.ECR_REPOSITORY }}:${{ env.IMAGE_TAG }}')

      // Registers a new task definition revision, updates the service to it, waits for stability, and verifies no rollback
      expect(deploy).toContain('aws ecs describe-task-definition')
      expect(deploy).toContain('aws ecs register-task-definition')
      expect(deploy).toMatch(/aws ecs update-service[\s\S]*--task-definition "\$NEW_TASK_DEF_ARN"/)
      // Anchored to uncommented lines so a commented-out command can't pass.
      const live = stripLineComments(deploy)
      expect(live).toContain('aws ecs wait services-stable')
      expect(live).toContain('aws ecs describe-services')
      expect(live).toMatch(/if \[ "\$RUNNING_TASK_DEF" != "\$NEW_TASK_DEF_ARN" \]/)
    })

    it('uses either the OIDC role or access keys, never both or empty inputs', () => {
      const live = stripLineComments(deploy)
      const oidc = step(live, 'Configure AWS credentials (OIDC deploy role)')
      const keys = step(live, 'Configure AWS credentials (access keys, pre-OIDC)')

      expect(oidc).toMatch(/if: vars\.AWS_DEPLOY_ROLE_ARN != ''/)
      expect(oidc).toContain('role-to-assume: ${{ vars.AWS_DEPLOY_ROLE_ARN }}')
      expect(oidc).not.toMatch(/aws-access-key-id|aws-secret-access-key|secrets\./)

      expect(keys).toMatch(/if: vars\.AWS_DEPLOY_ROLE_ARN == ''/)
      expect(keys).toContain('aws-access-key-id: ${{ secrets.AWS_ACCESS_KEY_ID }}')
      expect(keys).toContain('aws-secret-access-key: ${{ secrets.AWS_SECRET_ACCESS_KEY }}')
      expect(keys).not.toContain('role-to-assume')

      // No other step configures credentials.
      expect(live.match(/aws-actions\/configure-aws-credentials@/g)).toHaveLength(2)
    })

    it('only rebuilds an image on ImageNotFoundException, failing fast on other ECR errors', () => {
      const check = step(stripLineComments(deploy), 'Check for existing immutable image')
      expect(check).not.toContain('2>/dev/null')
      expect(check).toMatch(/elif grep -q 'ImageNotFoundException'[^\n]*\n\s*echo "exists=false"/)
      expect(check).toMatch(/else\n\s*cat [^\n]*>&2\n\s*exit 1/)
    })

    it('requests OIDC id-token permission in the production environment', () => {
      const perms = topLevel(deploy, 'permissions')
      expect(perms).toMatch(/id-token:\s*write/)
      expect(perms).toMatch(/contents:\s*read/)
      expect(topLevel(deploy, 'jobs')).toMatch(/environment:\s*production/)
    })
  })
})

describe('Playwright e2e matrix', () => {
  // test.yml runs one job per Playwright project. A project added to
  // playwright.config.js but not to the matrix would never run in CI and the
  // summary check would still pass, so the two lists must match.
  const workflow = read('.github/workflows/test.yml')
  const job = workflow.match(/^ {2}e2e-project:\n((?: {4,}.*\n|\s*\n)*)/m)?.[1] ?? ''

  function configProjects() {
    // Firefox is left out on macOS unless E2E_FIREFOX=1; CI (Linux) runs it.
    const saved = process.env.E2E_FIREFOX
    process.env.E2E_FIREFOX = '1'
    try {
      const configPath = require.resolve('../../playwright.config.js')
      delete require.cache[configPath]
      return require(configPath).projects
    } finally {
      if (saved === undefined) delete process.env.E2E_FIREFOX
      else process.env.E2E_FIREFOX = saved
    }
  }

  // Each matrix entry runs a space-separated list of projects in one job.
  const groups = () => [...job.matchAll(/^ {12}projects: (.+)$/gm)].map((m) => m[1].trim().split(/\s+/))

  it('runs every project in playwright.config.js exactly once, and no others', () => {
    const matrix = groups().flat()
    const configured = configProjects().map((p) => p.name)
    expect(matrix.length).toBeGreaterThan(0)
    // Sorting without de-duplicating also catches a project listed twice.
    expect([...matrix].sort()).toEqual([...configured].sort())
  })

  it('runs on GitHub-hosted runners in the Playwright image matching @playwright/test', () => {
    // The official image ships every browser and its system libraries, so the
    // job never installs them. Its tag must match the installed version.
    const installed = require('../../package-lock.json').packages['node_modules/@playwright/test'].version
    expect(job).toMatch(/^ {4}runs-on: ubuntu-latest$/m)
    expect(job).toContain(`image: mcr.microsoft.com/playwright:v${installed}-noble`)
    expect(job).not.toMatch(/playwright install/)
  })

  it('passes each job its whole project list and keeps one report per job', () => {
    // A job must run every project in its group, not just the first one.
    expect(job).toMatch(/^ {8}PROJECTS: \$\{\{ matrix\.projects \}\}$/m)
    expect(job).toContain('read -ra projects <<< "$PROJECTS"')
    expect(job).toContain('npm run test:e2e -- "${projects[@]/#/--project=}"')
    expect(job).toContain('name: Playwright e2e (${{ matrix.projects }})')
    const names = [...job.matchAll(/^ {10}- group: (\S+)$/gm)].map((m) => m[1])
    expect(names).toHaveLength(groups().length)
    expect(new Set(names).size).toBe(names.length)
    expect(job).toContain('name: playwright-report-${{ matrix.group }}')
  })

  it('points the tests at the DynamoDB Local service container', () => {
    const live = stripLineComments(job)
    expect(live).toMatch(/^ {4}services:\n {6}dynamodb-local:\n {8}image: amazon\/dynamodb-local:latest$/m)
    expect(live).toMatch(/^ {6}DYNAMODB_ENDPOINT: http:\/\/dynamodb-local:8000$/m)
  })

  it('gives each browser engine its own job', () => {
    expect(groups()).toHaveLength(4)
  })

  it('bounds the summary job, which checks the matrix result and test outcome', () => {
    const summary = workflow.match(/^ {2}e2e:\n((?: {4,}.*\n|\s*\n)*)/m)?.[1] ?? ''
    expect(summary).toMatch(/^ {4}timeout-minutes: 5$/m)
    expect(summary).toMatch(/needs: \[test, e2e-project\]/)
  })
})

describe('change-based CI test selection', () => {
  const testYaml = stripLineComments(read('.github/workflows/test.yml'))
  const jobBlock = (yaml, name) =>
    yaml.match(new RegExp(`^ {2}${name}:\\n((?: {4,}.*\\n|\\s*\\n)*)`, 'm'))?.[1] ?? ''

  function configProjects() {
    const saved = process.env.E2E_FIREFOX
    process.env.E2E_FIREFOX = '1'
    try {
      const configPath = require.resolve('../../playwright.config.js')
      delete require.cache[configPath]
      return require(configPath).projects
    } finally {
      if (saved === undefined) delete process.env.E2E_FIREFOX
      else process.env.E2E_FIREFOX = saved
    }
  }

  it('keeps test.yml workflow name and triggers without path filters so required check names always report', () => {
    expect(testYaml).toMatch(/^name: NPM Test Suites Execution$/m)
    const onBlock = topLevel(testYaml, 'on')
    expect(onBlock).toMatch(/branches: \[ "main" \]/)
    expect(onBlock).toMatch(/pull_request:/)
    expect(onBlock).toMatch(/types: \[opened, synchronize, reopened, labeled\]/)
    expect(onBlock).toMatch(/workflow_dispatch:/)
    expect(onBlock).not.toMatch(/^\s+paths(?:-ignore)?:/m)
  })

  it('fails open to the full suite if the classifier script exits non-zero', () => {
    const testJob = jobBlock(testYaml, 'test')
    const selectStep = step(testJob, 'Select test suites for changed files')
    expect(selectStep).toContain('if ! node ci/select-tests.js; then')
    expect(selectStep).toContain('echo "mode=full"')
    expect(selectStep).toContain('echo "run_jest=true"')
    expect(selectStep).toContain('echo "run_integration=true"')
    expect(selectStep).toContain('echo "run_e2e=true"')
  })

  it('always runs full Jest, integration, and all Playwright projects on main and workflow_dispatch', () => {
    const testJob = jobBlock(testYaml, 'test')
    const coverageStep = step(testJob, 'Run tests with coverage')
    expect(coverageStep).toContain("github.event_name != 'pull_request' || steps.select.outputs.run_jest != 'false'")

    const integrationJob = jobBlock(testYaml, 'integration')
    expect(integrationJob).toMatch(
      /^ {4}if: \$\{\{ github\.event_name != 'pull_request' \|\| needs\.test\.outputs\.run_integration != 'false' \}\}$/m
    )
    expect(integrationJob).toContain('if [ "$EVENT_NAME" = "pull_request" ] && [ -n "$INTEGRATION_SPECS" ]; then')
    expect(integrationJob).toContain('npx jest __tests__/integration')

    const e2eProjectJob = jobBlock(testYaml, 'e2e-project')
    expect(e2eProjectJob).toMatch(
      /^ {4}if: \$\{\{ github\.event_name != 'pull_request' \|\| needs\.test\.outputs\.run_e2e != 'false' \}\}$/m
    )
    expect(e2eProjectJob).toContain('if [ "$EVENT_NAME" = "pull_request" ] && [ -n "$E2E_SPECS" ]; then')

    const e2eSummary = jobBlock(testYaml, 'e2e')
    expect(e2eSummary).toContain('name: Playwright end-to-end tests')
    expect(e2eSummary).toContain(
      'if [ "$EVENT_NAME" = "pull_request" ] && [ "$TEST_RESULT" = "success" ] && [ "$RUN_E2E" = "false" ] && [ "$E2E_RESULT" = "skipped" ]; then'
    )
  })
})

describe('DynamoDB Local in CI', () => {
  // GitHub-hosted runners are fresh per job: the integration job starts the
  // compose service (in-memory, -sharedDb) and the e2e jobs use a service
  // container, so no job ever needs to clean up after another.
  const workflow = stripLineComments(read('.github/workflows/test.yml'))
  const jobBlock = (name) =>
    workflow.match(new RegExp(`^ {2}${name}:\\n((?: {4,}.*\\n|\\s*\\n)*)`, 'm'))?.[1] ?? ''

  it.each(fs.readdirSync(path.resolve(__dirname, '../../.github/workflows')).filter((f) => /\.ya?ml$/.test(f)))(
    '%s runs every job on GitHub-hosted runners',
    (file) => {
      // This repository is public: a self-hosted runner would run fork pull
      // requests' code on the runner's host.
      const yaml = stripLineComments(read(`.github/workflows/${file}`))
      const runners = [...yaml.matchAll(/^ {4}runs-on: (.+)$/gm)].map((m) => m[1])
      expect(runners.length).toBeGreaterThan(0)
      expect(new Set(runners)).toEqual(new Set(['ubuntu-latest']))
    }
  )

  it('starts the in-memory, shared-database compose service for the integration job', () => {
    const job = jobBlock('integration')
    expect(step(job, 'Start DynamoDB Local')).toContain('docker compose up -d dynamodb-local')
    expect(read('docker-compose.yml')).toMatch(/-jar DynamoDBLocal\.jar -sharedDb -inMemory/)
    expect(job).toMatch(/DYNAMODB_ENDPOINT: http:\/\/localhost:8000$/m)
  })
})

describe('test workflow concurrency', () => {
  // A new push cancels the superseded PR run, but a run on main gates the
  // workflow_run deploy chain (terraform.yml -> deploy.yml) and must finish.
  const concurrency = topLevel(stripLineComments(read('.github/workflows/test.yml')), 'concurrency')

  it('groups runs per ref', () => {
    expect(concurrency).toMatch(/^ {2}group: test-\$\{\{ github\.ref \}\}$/m)
  })

  it('never cancels a run on main', () => {
    expect(concurrency).toMatch(/^ {2}cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' \}\}$/m)
  })
})
