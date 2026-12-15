/**
 * The privacy page must describe what the infrastructure really keeps.
 * If a retention period changes in Terraform or the app, this fails until the
 * page (an owner-approved legal statement) is updated to match.
 */
const fs = require('fs')
const path = require('path')
const { readTfFile, getResourceBlocks, getResourceBlock } = require('./helpers/tfHelper')

const ROOT = path.resolve(__dirname, '../..')
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8')
const privacy = read('app/privacy/page.js')
const about = read('app/about/page.js')
const tfFiles = fs.readdirSync(path.join(ROOT, 'terraform')).filter((f) => f.endsWith('.tf'))

/** Every .js file under the app's source directories, plus proxy.js. */
function sourceFiles() {
  const out = ['proxy.js']
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(rel)
      else if (/\.(js|jsx|mjs)$/.test(entry.name)) out.push(rel)
    }
  }
  for (const dir of ['app', 'lib', 'components']) walk(dir)
  return out
}

/** The text of a call from its opening parenthesis to the matching close. */
function callArgs(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++
    else if (text[i] === ')' && --depth === 0) return text.slice(open + 1, i)
  }
  return text.slice(open + 1)
}

/** Resolves a cookie-name expression to the name the browser sees (dev name for the session). */
function cookieName(expr, file) {
  const literal = expr.match(/^["'`]([\w-]+)["'`]$/)
  if (literal) return literal[1]
  if (expr === 'sessionCookieName()') return 'session'
  const constant = new RegExp(`const ${expr} = "([\\w-]+)"`)
  for (const f of [file, ...sourceFiles()]) {
    const m = read(f).match(constant)
    if (m) return m[1]
  }
  throw new Error(`Can't resolve cookie name ${expr} in ${file}; teach privacy-retention.test.js about it`)
}

/**
 * Names of every cookie the app sets with a lifetime. Calls with maxAge: 0
 * only clear a cookie (such as the old auth_token), so they are skipped.
 */
function cookiesSetByApp() {
  const names = new Set()
  for (const file of sourceFiles()) {
    const text = read(file)
    for (const m of text.matchAll(/cookies\.set\(/g)) {
      const args = callArgs(text, m.index + m[0].length - 1)
      if (/maxAge:\s*0\b/.test(args)) continue
      const expr = args.match(/\bname:\s*([^,}]+?)\s*[,}]/)?.[1]
      if (!expr) throw new Error(`Can't find the cookie name in ${file}: cookies.set(${args})`)
      names.add(cookieName(expr, file))
    }
    for (const m of text.matchAll(/document\.cookie\s*=\s*`\$\{(\w+)\}=|document\.cookie\s*=\s*["'`]([\w-]+)=/g)) {
      names.add(m[2] ?? cookieName(m[1], file))
    }
  }
  return [...names].sort()
}

describe('privacy page retention matches the infrastructure', () => {
  it('states 35-day backups, matching PITR on every table (the AWS default period)', () => {
    const tables = getResourceBlocks(readTfFile('dynamodb.tf'), 'aws_dynamodb_table')
    expect(tables.length).toBeGreaterThan(0)
    for (const { content } of tables) {
      expect(content).toMatch(/point_in_time_recovery\s*\{\s*enabled\s*=\s*true\s*\}/)
      // A custom period would need new wording; the default is 35 days.
      expect(content).not.toMatch(/recovery_period_in_days/)
    }
    expect(privacy).toContain('stays in those backups for up to 35 days')
  })

  it('states 1-year logs, matching every CloudWatch log group in any .tf file', () => {
    // Every file, so a log group added elsewhere can't keep logs forever unseen.
    const groups = tfFiles.flatMap((f) => getResourceBlocks(readTfFile(f), 'aws_cloudwatch_log_group'))
    expect(groups.length).toBeGreaterThanOrEqual(3)
    for (const { name, content } of groups) {
      expect([name, content.match(/retention_in_days\s*=\s*(\d+)/)?.[1]]).toEqual([name, '365'])
    }
    expect(privacy).toContain('kept for up to 1 year and then deleted automatically')
  })

  it('expires the ALB and CloudTrail log buckets after 1 year', () => {
    const audit = readTfFile('audit.tf')
    expect(audit).toMatch(/log_retention_days\s*=\s*365\b/)
    // CloudTrail keeps one extra day so expiry runs after the 365-day
    // COMPLIANCE object lock has lifted.
    const expected = { alb_logs: 'local.log_retention_days', cloudtrail: 'local.log_retention_days + 1' }
    for (const [bucket, days] of Object.entries(expected)) {
      const block = getResourceBlock(audit, 'aws_s3_bucket_lifecycle_configuration', bucket)
      expect([bucket, block]).not.toEqual([bucket, null])
      expect(block).toMatch(/status\s*=\s*"Enabled"/)
      expect(block).toMatch(new RegExp(`expiration\\s*\\{\\s*days\\s*=\\s*${days.replace(/[.+]/g, '\\$&')}\\s*\\}`))
    }
  })

  it('states 400-day audit records, matching the audit TTL and the table TTL setting', () => {
    expect(read('lib/audit.js')).toMatch(/const TTL_SECONDS = 400 \* 24 \* 60 \* 60;/)
    // Without TTL on the table, records would be kept forever.
    const table = getResourceBlock(readTfFile('dynamodb.tf'), 'aws_dynamodb_table', 'audit')
    expect(table).toMatch(/ttl\s*\{\s*attribute_name\s*=\s*"expiresAt"\s*enabled\s*=\s*true\s*\}/)
    expect(privacy).toContain('about 13 months (400 days)')
    expect(privacy).toContain('kept even after you delete your account')
  })

  it('names the customer-managed table key', () => {
    for (const { content } of getResourceBlocks(readTfFile('dynamodb.tf'), 'aws_dynamodb_table')) {
      expect(content).toMatch(/kms_key_arn\s*=\s*aws_kms_key\.dynamodb\.arn/)
    }
    expect(privacy).toContain('customer-managed')
    expect(privacy).not.toContain('AWS-managed')
  })

  it('lists every cookie the app sets, wherever it is set', () => {
    const set = cookiesSetByApp()
    // Guards the scan itself: these are known to exist.
    expect(set).toEqual(expect.arrayContaining(['session', 'mfa_challenge', 'oauth_state', 'theme']))
    for (const name of set) expect([name, privacy.includes(`\`${name}\``)]).toEqual([name, true])
  })

  it('states the cookie lifetimes the code uses', () => {
    expect(read('lib/mfa/store.js')).toMatch(/export const CHALLENGE_TTL_MS = 5 \* 60 \* 1000;/)
    expect(read('lib/mfa/challengeCookie.js')).toMatch(/maxAge: Math\.floor\(CHALLENGE_TTL_MS \/ 1000\)/)
    expect(privacy).toContain('`mfa_challenge` (5 minutes)')
    expect(read('app/api/auth/oauth/[provider]/route.js')).toMatch(/maxAge: 60 \* 10,/)
    expect(privacy).toContain('`oauth_next` (10 minutes)')
  })

  it.each([
    ['privacy', privacy],
    ['about', about],
  ])('%s page drops the old zero-retention claims', (_page, text) => {
    expect(text).not.toMatch(/Zero Data Retention/i)
    expect(text).not.toMatch(/no backups|do not keep backups/i)
    expect(text).not.toMatch(/after 7 days/)
    expect(text).not.toMatch(/irrevocabl/i)
  })

  it('keeps the About page link pointing at the retention section', () => {
    expect(privacy).toContain('id="data-retention"')
    expect(about).toContain('/privacy#data-retention')
  })

  it('discloses aggregate first-party usage metrics with no cookies, no third parties and ~40-day marker window', () => {
    const metricsLib = read('lib/metrics.js')
    expect(metricsLib).toMatch(/export const COUNT_TTL_DAYS = 400;/)
    expect(metricsLib).toMatch(/export const MARKER_TTL_DAYS = 2;/)
    const table = getResourceBlock(readTfFile('dynamodb.tf'), 'aws_dynamodb_table', 'metrics')
    expect(table).toMatch(/ttl\s*\{\s*attribute_name\s*=\s*"expiresAt"\s*enabled\s*=\s*true\s*\}/)

    expect(privacy).toContain('aggregate, first-party')
    expect(privacy).toContain('no cookies')
    expect(privacy).toContain('no third parties')
    expect(privacy).toContain('no per-person history')
    expect(privacy).toContain('contain no personal data')
    expect(privacy).toContain('up to about 40 days')
    expect(privacy).toContain('2 days')
    expect(privacy).toContain('35 days')
    expect(privacy).toContain('audited AWS backup and key controls')
  })
})
