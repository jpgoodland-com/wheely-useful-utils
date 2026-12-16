const fs = require('fs')
const path = require('path')
const { readTfFile, getResourceBlock } = require('./helpers/tfHelper')

const ROOT = path.resolve(__dirname, '../..')

// IAM authorizes each DynamoDB request by the action it performs. A
// TransactWriteItems call is checked per item, so a ConditionCheck needs
// dynamodb:ConditionCheckItem even though no command is named after it.
const COMMAND_ACTIONS = {
  GetCommand: 'dynamodb:GetItem',
  BatchGetCommand: 'dynamodb:BatchGetItem',
  PutCommand: 'dynamodb:PutItem',
  UpdateCommand: 'dynamodb:UpdateItem',
  DeleteCommand: 'dynamodb:DeleteItem',
  QueryCommand: 'dynamodb:Query',
  ScanCommand: 'dynamodb:Scan',
  BatchWriteCommand: 'dynamodb:BatchWriteItem',
  TransactGetCommand: 'dynamodb:GetItem',
}
const TRANSACT_ITEM_ACTIONS = {
  ConditionCheck: 'dynamodb:ConditionCheckItem',
  Put: 'dynamodb:PutItem',
  Update: 'dynamodb:UpdateItem',
  Delete: 'dynamodb:DeleteItem',
}

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return /\.(js|mjs)$/.test(entry.name) ? [full] : []
  })
}

// KMS commands the metrics module could call, and the IAM action each needs.
const KMS_COMMAND_ACTIONS = {
  GenerateMacCommand: 'kms:GenerateMac',
  VerifyMacCommand: 'kms:VerifyMac',
  EncryptCommand: 'kms:Encrypt',
  DecryptCommand: 'kms:Decrypt',
  GenerateDataKeyCommand: 'kms:GenerateDataKey',
  DescribeKeyCommand: 'kms:DescribeKey',
}

const appFiles = () => ['lib', 'app'].flatMap((d) => sourceFiles(path.join(ROOT, d)))

// Code that uses the metrics table runs under task_metrics and
// task_kms_metrics, not task_dynamodb, so it is checked against those.
// lib/metricsRead.js takes the table name as an argument (the usage-report
// script passes its own client), so it is listed by name.
const METRICS_READER = path.join('lib', 'metricsRead.js')
const usesMetricsTable = (src, rel) => /\bTableNames\.Metrics\b/.test(src) || rel === METRICS_READER

const policyActions = (name, prefix) => {
  const policy = getResourceBlock(readTfFile('iam.tf'), 'aws_iam_role_policy', name)
  expect([name, policy]).not.toEqual([name, null])
  return [...policy.matchAll(new RegExp(`"(${prefix}:[A-Za-z*]+)"`, 'g'))].map((m) => m[1])
}

/**
 * { action: [files that need it] } for every DynamoDB call in lib/ and app/.
 * `metrics` picks the files that use the metrics table (true) or the rest (false).
 */
function actionsUsedByApp({ metrics = false } = {}) {
  const used = {}
  const need = (action, file) => {
    used[action] = used[action] || []
    if (!used[action].includes(file)) used[action].push(file)
  }

  for (const file of appFiles()) {
    const src = fs.readFileSync(file, 'utf8')
    const rel = path.relative(ROOT, file)
    if (usesMetricsTable(src, rel) !== metrics) continue
    for (const [command, action] of Object.entries(COMMAND_ACTIONS)) {
      if (new RegExp(`\\bnew\\s+${command}\\b`).test(src)) need(action, rel)
    }
    if (/\bTransactWriteCommand\b/.test(src)) {
      for (const [itemType, action] of Object.entries(TRANSACT_ITEM_ACTIONS)) {
        if (new RegExp(`\\b${itemType}\\s*:`).test(src)) need(action, rel)
      }
    }
  }
  return used
}

describe('ECS task role DynamoDB actions (iam.tf)', () => {
  let allowed

  beforeAll(() => {
    const policy = getResourceBlock(readTfFile('iam.tf'), 'aws_iam_role_policy', 'task_dynamodb')
    expect(policy).not.toBeNull()
    allowed = [...policy.matchAll(/"(dynamodb:[A-Za-z]+)"/g)].map((m) => m[1])
  })

  it('finds the DynamoDB calls the app makes', () => {
    const used = actionsUsedByApp()
    expect(used['dynamodb:GetItem']).toBeDefined()
    expect(used['dynamodb:ConditionCheckItem']).toContain(path.join('lib', 'capacity', 'store.js'))
  })

  it('allows every DynamoDB action the app code performs', () => {
    const missing = Object.entries(actionsUsedByApp())
      .filter(([action]) => !allowed.includes(action))
      .map(([action, files]) => `${action} (used by ${files.join(', ')})`)
    expect(missing).toEqual([])
  })

  it('allows ConditionCheckItem on the capacity plans table for availability saves', () => {
    const policy = getResourceBlock(readTfFile('iam.tf'), 'aws_iam_role_policy', 'task_dynamodb')
    expect(allowed).toContain('dynamodb:ConditionCheckItem')
    expect(policy).toContain('aws_dynamodb_table.capacity_plans.arn')
  })
})

describe('metrics code against its own policies', () => {
  const metricsFiles = () => appFiles().filter((f) => usesMetricsTable(fs.readFileSync(f, 'utf8'), path.relative(ROOT, f))).map((f) => path.relative(ROOT, f)).sort()

  it('finds the metrics writer, the reader and the admin route, and no other user of the metrics table', () => {
    expect(metricsFiles()).toEqual([
      path.join('app', 'api', 'admin', 'metrics', 'route.js'),
      path.join('lib', 'metrics.js'),
      METRICS_READER,
    ])
  })

  it('reads the metrics table only through lib/metricsRead.js', () => {
    const route = fs.readFileSync(path.join(ROOT, 'app', 'api', 'admin', 'metrics', 'route.js'), 'utf8')
    expect(route).toMatch(/readMetricDays\(docClient, TableNames\.Metrics,/)
    expect(route).not.toMatch(/\bnew\s+\w+Command\b/)
  })

  it('performs only DynamoDB actions task_metrics allows', () => {
    const allowed = policyActions('task_metrics', 'dynamodb')
    const used = actionsUsedByApp({ metrics: true })
    expect(Object.keys(used).sort()).toEqual(['dynamodb:BatchGetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'])
    expect(used['dynamodb:BatchGetItem']).toEqual([METRICS_READER])
    const missing = Object.entries(used)
      .filter(([action]) => !allowed.includes(action))
      .map(([action, files]) => `${action} (used by ${files.join(', ')})`)
    expect(missing).toEqual([])
  })

  it('performs only KMS actions task_kms_metrics allows', () => {
    const allowed = policyActions('task_kms_metrics', 'kms')
    const used = new Set()
    for (const file of metricsFiles()) {
      const src = fs.readFileSync(path.join(ROOT, file), 'utf8')
      for (const [command, action] of Object.entries(KMS_COMMAND_ACTIONS)) {
        if (new RegExp(`\\bnew\\s+${command}\\b`).test(src)) used.add(action)
      }
      // A KMS command this test doesn't know would slip past the check above.
      for (const m of src.matchAll(/\bnew\s+(\w+Command)\b/g)) {
        if (!(m[1] in KMS_COMMAND_ACTIONS) && !(m[1] in COMMAND_ACTIONS)) throw new Error(`Unknown command ${m[1]} in ${file}; add it to this test`)
      }
    }
    expect([...used]).toEqual(['kms:GenerateMac'])
    expect([...used].filter((a) => !allowed.includes(a))).toEqual([])
  })
})
