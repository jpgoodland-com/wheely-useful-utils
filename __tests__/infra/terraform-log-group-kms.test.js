/**
 * CloudWatch log group encryption at rest.
 *
 * The Terraform-managed log groups (app, WAF and ECS events) must use the
 * customer-managed `logs` KMS key instead of CloudWatch's AWS-owned default
 * encryption. The key's policy grants CloudWatch Logs only data-key and
 * describe operations, bound to this app's exact log group ARNs through the
 * aws:logs:arn encryption-context condition.
 */
const fs = require('fs')
const { readTfFile, getResourceBlock, getResourceBlocks, TERRAFORM_DIR } = require('./helpers/tfHelper')

/**
 * Every aws_cloudwatch_log_group resource in every .tf file under terraform/,
 * tagged with the file it came from, so a new log group is picked up without
 * editing this test.
 * @returns {Array<{ file: string, name: string, content: string }>}
 */
const allLogGroups = () =>
  fs
    .readdirSync(TERRAFORM_DIR)
    .filter((f) => f.endsWith('.tf'))
    .flatMap((file) =>
      getResourceBlocks(readTfFile(file), 'aws_cloudwatch_log_group').map((b) => ({ file, ...b }))
    )

describe('CloudWatch log group encryption', () => {
  describe('log groups use the customer-managed logs key', () => {
    it('finds the three Terraform-managed log groups', () => {
      expect(allLogGroups().map((g) => g.name)).toEqual(expect.arrayContaining(['app', 'ecs_events', 'waf']))
    })

    it('sets kms_key_id on every aws_cloudwatch_log_group in every terraform file', () => {
      for (const { file, name, content } of allLogGroups()) {
        expect({ file, name, ok: /^\s*kms_key_id\s*=\s*aws_kms_key\.logs\.arn\b/m.test(content) }).toEqual({ file, name, ok: true })
      }
    })
  })

  describe('the logs KMS key (kms.tf)', () => {
    let logsKey

    beforeAll(() => {
      logsKey = getResourceBlock(readTfFile('kms.tf'), 'aws_kms_key', 'logs')
    })

    it('exists', () => {
      expect(logsKey).not.toBeNull()
    })

    it('rotates and keeps a 30-day deletion window', () => {
      expect(logsKey).toMatch(/enable_key_rotation\s*=\s*true/)
      expect(logsKey).toMatch(/deletion_window_in_days\s*=\s*30/)
    })

    it('has a dedicated alias', () => {
      const alias = getResourceBlock(readTfFile('kms.tf'), 'aws_kms_alias', 'logs')
      expect(alias).not.toBeNull()
      expect(alias).toMatch(/name\s*=\s*"alias\/\$\{var\.app_name\}-logs"/)
      expect(alias).toMatch(/target_key_id\s*=\s*aws_kms_key\.logs\.key_id/)
    })

    it('keeps the AccountAdministration statement', () => {
      expect(logsKey).toMatch(/Sid\s*=\s*"AccountAdministration"/)
    })

    /** The AllowCloudWatchLogs statement object, from its Sid to its closing brace. */
    const serviceStatement = () => {
      const start = logsKey.indexOf('Sid       = "AllowCloudWatchLogs"')
      expect(start).toBeGreaterThan(-1)
      const end = logsKey.indexOf('\n      },', start)
      return logsKey.slice(start, end)
    }

    it('grants the region-scoped CloudWatch Logs service principal exactly the data-key and describe actions', () => {
      const stmt = serviceStatement()
      expect(stmt).toMatch(/Service\s*=\s*"logs\.\$\{var\.aws_region\}\.amazonaws\.com"/)
      const actions = stmt.match(/Action\s*=\s*\[([^\]]*)\]/)
      expect(actions).not.toBeNull()
      const list = [...actions[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort()
      // An exact match, so a privileged action (kms:PutKeyPolicy,
      // kms:ScheduleKeyDeletion, kms:*) added to the service grant fails.
      expect(list).toEqual(['kms:Decrypt*', 'kms:Describe*', 'kms:Encrypt*', 'kms:GenerateDataKey*', 'kms:ReEncrypt*'])
    })

    it('does not give the service principal the kms:* wildcard (only account admin does)', () => {
      expect(serviceStatement()).not.toContain('"kms:*"')
      expect([...logsKey.matchAll(/"kms:\*"/g)]).toHaveLength(1)
    })

    it('binds the service grant to exactly this app\'s log group ARNs via the aws:logs:arn encryption-context condition', () => {
      const stmt = serviceStatement()
      expect(stmt).toContain('"kms:EncryptionContext:aws:logs:arn"')
      // ArnEquals on exact ARNs, not ArnLike: a wildcard would let any other
      // group whose name contains the app name (e.g. staging) use the key.
      expect(stmt).toContain('ArnEquals')
      expect(stmt).not.toContain('ArnLike')
      expect(stmt).toMatch(
        /arn:aws:logs:\$\{var\.aws_region\}:\$\{data\.aws_caller_identity\.current\.account_id\}:log-group:\$\{name\}"/
      )
      expect(stmt).toMatch(/for name in local\.encrypted_log_group_names/)
      expect(stmt).not.toMatch(/log-group:[^"]*\*/)
    })

    it('lists every log group name in local.encrypted_log_group_names', () => {
      const kms = readTfFile('kms.tf')
      const local = kms.match(/encrypted_log_group_names\s*=\s*\[([^\]]*)\]/)
      expect(local).not.toBeNull()
      const allowed = [...local[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort()
      const actual = allLogGroups()
        .map(({ content }) => content.match(/^\s*name\s*=\s*"([^"]+)"/m)[1])
        .sort()
      expect(allowed).toEqual(actual)
    })
  })
})
