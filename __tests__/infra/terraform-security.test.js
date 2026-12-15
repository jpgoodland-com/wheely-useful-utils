const fs = require('fs')
const path = require('path')
const { readTfFile, getResourceBlock, getResourceBlocks, getDataBlock, stripLineComments } = require('./helpers/tfHelper')

/** Every "service:Action" string in a policy block, across all its statements, sorted and unique. */
const policyActions = (block) => [...new Set([...block.matchAll(/"((?:dynamodb|kms):[A-Za-z*]+)"/g)].map((m) => m[1]))].sort()

/** Every Resource value in a policy block (single values and list items), sorted and unique. */
const policyResources = (block) =>
  [...new Set([...block.matchAll(/Resource\s*=\s*(\[[^\]]*\]|[^\n]+)/g)].flatMap((m) =>
    m[1].replace(/^\[|\]$/g, '').split(',').map((r) => r.trim()).filter(Boolean)
  ))].sort()

/** Every value of every `Action = ...` in a policy block (any service, including a bare "*"), sorted and unique. */
const allPolicyActions = (block) =>
  [...new Set([...block.matchAll(/Action\s*=\s*(\[[^\]]*\]|"[^"]*")/g)].flatMap((m) =>
    [...m[1].matchAll(/"([^"]*)"/g)].map((a) => a[1])
  ))].sort()

/** The `{ Sid = "<sid>" ... }` statement of a jsonencode'd policy, up to its closing brace at the same depth. */
function statementBySid(block, sid) {
  const start = block.search(new RegExp(`Sid\\s*=\\s*"${sid}"`))
  if (start < 0) return ''
  let depth = 1
  let end = start
  while (depth > 0 && end < block.length) {
    if (block[end] === '{') depth++
    else if (block[end] === '}') depth--
    end++
  }
  return block.slice(start, end - 1)
}

describe('Infrastructure Security Configuration Tests', () => {
  describe('Network & Security Groups (networking.tf)', () => {
    let netContent

    beforeAll(() => {
      netContent = readTfFile('networking.tf')
    })

    it('configures ALB security group to accept only port 80 and 443 from internet', () => {
      const albSg = getResourceBlock(netContent, 'aws_security_group', 'alb')
      expect(albSg).not.toBeNull()

      expect(albSg).toMatch(/from_port\s*=\s*80[\s\S]*to_port\s*=\s*80/)
      expect(albSg).toMatch(/from_port\s*=\s*443[\s\S]*to_port\s*=\s*443/)
      // Should not expose application port 3000 on the ALB SG
      expect(albSg).not.toMatch(/from_port\s*=\s*3000/)
    })

    it('isolates ECS application security group to accept traffic ONLY from ALB security group', () => {
      const appSg = getResourceBlock(netContent, 'aws_security_group', 'app')
      expect(appSg).not.toBeNull()

      // Ingress on port 3000 from ALB security group only
      expect(appSg).toMatch(/from_port\s*=\s*3000/)
      expect(appSg).toMatch(/to_port\s*=\s*3000/)
      expect(appSg).toMatch(/security_groups\s*=\s*\[aws_security_group\.alb\.id\]/)

      // Ensure ingress does NOT allow public 0.0.0.0/0 or ::/0
      const ingressBlockMatch = appSg.match(/ingress\s*\{[\s\S]*?\}/)
      expect(ingressBlockMatch).not.toBeNull()
      const ingressBlock = ingressBlockMatch[0]
      expect(ingressBlock).not.toContain('"0.0.0.0/0"')
      expect(ingressBlock).not.toContain('"::/0"')
    })
  })

  describe('ALB & TLS Listeners (alb.tf)', () => {
    let albContent

    beforeAll(() => {
      albContent = readTfFile('alb.tf')
    })

    it('enforces HTTP to HTTPS permanent 301 redirection on port 80', () => {
      const redirectListener = getResourceBlock(albContent, 'aws_lb_listener', 'http_redirect')
      expect(redirectListener).not.toBeNull()
      expect(redirectListener).toMatch(/port\s*=\s*80/)
      expect(redirectListener).toMatch(/protocol\s*=\s*"HTTP"/)
      expect(redirectListener).toMatch(/status_code\s*=\s*"HTTP_301"/)
      expect(redirectListener).toMatch(/protocol\s*=\s*"HTTPS"/)
    })

    it('enforces modern TLS 1.3/1.2 security policy on port 443', () => {
      const httpsListener = getResourceBlock(albContent, 'aws_lb_listener', 'https')
      expect(httpsListener).not.toBeNull()
      expect(httpsListener).toMatch(/port\s*=\s*443/)
      expect(httpsListener).toMatch(/protocol\s*=\s*"HTTPS"/)
      expect(httpsListener).toMatch(/ssl_policy\s*=\s*"ELBSecurityPolicy-TLS13-1-2-2021-06"/)
    })
  })

  describe('IAM Least Privilege Policies (iam.tf)', () => {
    let iamContent

    beforeAll(() => {
      iamContent = readTfFile('iam.tf')
    })

    it('scopes DynamoDB permissions strictly to table and index ARNs (no wildcard resources)', () => {
      const dynamoPolicy = getResourceBlock(iamContent, 'aws_iam_role_policy', 'task_dynamodb')
      expect(dynamoPolicy).not.toBeNull()

      // Actions must be standard CRUD operations
      expect(dynamoPolicy).toContain('"dynamodb:GetItem"')
      expect(dynamoPolicy).toContain('"dynamodb:PutItem"')
      expect(dynamoPolicy).toContain('"dynamodb:Query"')

      // Resources must be explicitly specified table ARNs and indexes
      expect(dynamoPolicy).toContain('aws_dynamodb_table.users.arn')
      expect(dynamoPolicy).toContain('aws_dynamodb_table.wheels.arn')
      expect(dynamoPolicy).toContain('aws_dynamodb_table.coinflip.arn')
      expect(dynamoPolicy).toContain('"${aws_dynamodb_table.coinflip.arn}/index/*"')
      expect(dynamoPolicy).toContain('aws_dynamodb_table.capacity_plans.arn')
      expect(dynamoPolicy).toContain('aws_dynamodb_table.orgs.arn')
      expect(dynamoPolicy).toContain('aws_dynamodb_table.access.arn')

      // Must NOT grant global wildcard access to all DynamoDB tables
      expect(dynamoPolicy).not.toMatch(/"Resource"\s*:\s*"\*"/)
    })

    it('restricts SES sending permissions with a sender address condition', () => {
      const sesPolicy = getResourceBlock(iamContent, 'aws_iam_role_policy', 'task_ses')
      expect(sesPolicy).not.toBeNull()
      expect(sesPolicy).toContain('"ses:SendEmail"')
      expect(sesPolicy).toContain('"ses:FromAddress" = "no-reply@${var.domain}"')
    })

    it('makes the audit table append-only for the app', () => {
      const audit = getResourceBlock(iamContent, 'aws_iam_role_policy', 'task_audit')
      expect(audit).toMatch(/Action = \["dynamodb:PutItem", "dynamodb:Query"\]/)
      expect(audit).toContain('aws_dynamodb_table.audit.arn')
      // No other policy may grant write access to it.
      const dynamo = getResourceBlock(iamContent, 'aws_iam_role_policy', 'task_dynamodb')
      expect(dynamo).not.toContain('aws_dynamodb_table.audit')
    })

    it('gives the metrics table its own add-and-read-only policy', () => {
      const metrics = getResourceBlock(iamContent, 'aws_iam_role_policy', 'task_metrics')
      // Every action in the policy, across all statements, not just one match.
      expect(policyActions(metrics)).toEqual(['dynamodb:BatchGetItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'])
      expect(policyResources(metrics)).toEqual(['aws_dynamodb_table.metrics.arn'])
      expect(metrics).not.toMatch(/\/index\/|dynamodb:\*|"\*"/)
      for (const action of ['DeleteItem', 'Scan', 'BatchWriteItem', 'Query', 'TransactWriteItems']) {
        expect(metrics).not.toContain(`dynamodb:${action}`)
      }
      // No other policy may reach the table.
      for (const { name, content } of getResourceBlocks(iamContent, 'aws_iam_role_policy')) {
        if (name !== 'task_metrics') expect({ name, metrics: content.includes('aws_dynamodb_table.metrics') }).toEqual({ name, metrics: false })
      }
    })

    it('lets the task only GenerateMac with the metrics HMAC key', () => {
      const kms = getResourceBlock(iamContent, 'aws_iam_role_policy', 'task_kms_metrics')
      expect(policyActions(kms)).toEqual(['kms:GenerateMac'])
      expect(policyResources(kms)).toEqual(['aws_kms_key.metrics_hmac.arn'])
      expect(kms).not.toMatch(/kms:\*|"\*"/)
      for (const { name, content } of getResourceBlocks(iamContent, 'aws_iam_role_policy')) {
        if (name !== 'task_kms_metrics') expect({ name, key: content.includes('aws_kms_key.metrics_hmac') }).toEqual({ name, key: false })
      }
      expect(readTfFile('ecs.tf')).toMatch(/name = "METRICS_HMAC_KEY_ID", value = aws_kms_key\.metrics_hmac\.arn/)
    })

    it('scopes KMS use to the app key and requires an encryption context', () => {
      const kmsPolicy = getResourceBlock(iamContent, 'aws_iam_role_policy', 'task_kms')
      expect(kmsPolicy).not.toBeNull()
      expect(kmsPolicy).toMatch(/Action\s*=\s*\["kms:Encrypt", "kms:Decrypt"\]/)
      expect(kmsPolicy).toMatch(/Resource\s*=\s*aws_kms_key\.app\.arn/)
      expect(kmsPolicy).toContain('"kms:EncryptionContextKeys" = "false"')
      expect(kmsPolicy).not.toMatch(/kms:\*/)
    })

    it('scopes Secrets Manager access to specific secret ARNs', () => {
      const secretsPolicy = getResourceBlock(iamContent, 'aws_iam_role_policy', 'task_exec_secrets')
      expect(secretsPolicy).not.toBeNull()
      expect(secretsPolicy).toContain('"secretsmanager:GetSecretValue"')
      // Sessions are server-side; the old JWT signing secret must not come back.
      expect(secretsPolicy).not.toContain('jwt_secret')
      expect(secretsPolicy).toContain('aws_secretsmanager_secret.oauth_google.arn')
      expect(secretsPolicy).toContain('aws_secretsmanager_secret.oauth_microsoft.arn')
      expect(secretsPolicy).toContain('aws_secretsmanager_secret.oauth_github.arn')
      expect(secretsPolicy).not.toMatch(/"Resource"\s*:\s*"\*"/)
    })

    it('gives the GitHub OIDC deploy role exactly the actions deploy.yml needs', () => {
      const deployPolicy = stripLineComments(getResourceBlock(iamContent, 'aws_iam_role_policy', 'github_deploy') ?? '')
      expect(deployPolicy).not.toBe('')

      // The exact allowlist: anything added (e.g. "*", ecr:BatchDeleteImage,
      // which would defeat tag immutability, ecs:RunTask, ecs:ExecuteCommand,
      // iam:AttachRolePolicy) must be a deliberate change to this list.
      expect(allPolicyActions(deployPolicy)).toEqual([
        'ecr:BatchCheckLayerAvailability',
        'ecr:BatchGetImage',
        'ecr:CompleteLayerUpload',
        'ecr:DescribeImages',
        'ecr:GetAuthorizationToken',
        'ecr:GetDownloadUrlForLayer',
        'ecr:InitiateLayerUpload',
        'ecr:PutImage',
        'ecr:UploadLayerPart',
        'ecs:DescribeServices',
        'ecs:DescribeTaskDefinition',
        'ecs:RegisterTaskDefinition',
        'ecs:UpdateService',
        'iam:PassRole',
      ])
      expect(deployPolicy).not.toMatch(/NotAction|NotResource|Effect\s*=\s*"Deny"/)

      // Exactly these five statements, each with one Effect. A sixth statement
      // reusing an allowed action with a wider Resource would otherwise slip
      // past the deduplicated action allowlist above.
      expect([...deployPolicy.matchAll(/Sid\s*=\s*"([^"]+)"/g)].map((m) => m[1]).sort()).toEqual([
        'EcrAuth',
        'EcrPush',
        'EcsServiceDeploy',
        'EcsTaskDefinition',
        'PassTaskRoles',
      ])
      expect(deployPolicy.match(/Effect\s*=/g)).toHaveLength(5)

      // "*" resources only where AWS has no resource-level scoping, and nowhere else.
      expect(deployPolicy.match(/Resource\s*=\s*(?:"\*"|\[[^\]]*"\*"[^\]]*\])/g)).toHaveLength(2)
      expect(statementBySid(deployPolicy, 'EcrAuth')).toMatch(/Resource\s*=\s*"\*"/)
      expect(statementBySid(deployPolicy, 'EcsTaskDefinition')).toMatch(/Resource\s*=\s*"\*"/)
      expect(allPolicyActions(statementBySid(deployPolicy, 'EcrAuth'))).toEqual(['ecr:GetAuthorizationToken'])
      expect(allPolicyActions(statementBySid(deployPolicy, 'EcsTaskDefinition'))).toEqual([
        'ecs:DescribeTaskDefinition',
        'ecs:RegisterTaskDefinition',
      ])

      // EcsServiceDeploy must be scoped to the app ECS service, not "*"
      const serviceStmt = statementBySid(deployPolicy, 'EcsServiceDeploy')
      expect(policyResources(serviceStmt)).toEqual(['aws_ecs_service.app.id'])

      // ECR push must be scoped to the app and buildcache repositories
      expect(policyResources(statementBySid(deployPolicy, 'EcrPush'))).toEqual([
        'aws_ecr_repository.app.arn',
        'aws_ecr_repository.buildcache.arn',
      ])

      // iam:PassRole appears once, only in PassTaskRoles, scoped to the task
      // and execution roles and only to ECS tasks.
      expect(deployPolicy.match(/"iam:PassRole"/g)).toHaveLength(1)
      const passRoleStmt = statementBySid(deployPolicy, 'PassTaskRoles')
      expect(allPolicyActions(passRoleStmt)).toEqual(['iam:PassRole'])
      expect(policyResources(passRoleStmt)).toEqual(['aws_iam_role.task.arn', 'aws_iam_role.task_exec.arn'])
      expect(passRoleStmt).toMatch(/Condition\s*=\s*\{\s*StringEquals\s*=\s*\{\s*"iam:PassedToService"\s*=\s*"ecs-tasks\.amazonaws\.com"\s*\}/)
    })

    it('trusts only this repo\'s production environment via GitHub OIDC', () => {
      const role = stripLineComments(getResourceBlock(iamContent, 'aws_iam_role', 'github_deploy') ?? '')
      expect(role).toMatch(/assume_role_policy\s*=\s*data\.aws_iam_policy_document\.github_deploy_assume\.json/)
      expect(role).toMatch(/max_session_duration\s*=\s*3600/)

      const trust = stripLineComments(getDataBlock(iamContent, 'aws_iam_policy_document', 'github_deploy_assume') ?? '')
      expect(trust).toMatch(/actions\s*=\s*\["sts:AssumeRoleWithWebIdentity"\]/)
      expect(trust).toMatch(/identifiers\s*=\s*\[local\.github_oidc_provider_arn\]/)

      const conditions = [...trust.matchAll(/condition\s*\{([\s\S]*?)\n\s*\}/g)].map((m) => {
        const field = (k) => m[1].match(new RegExp(`${k}\\s*=\\s*(.*)`))?.[1].trim()
        return { test: field('test'), variable: field('variable'), values: field('values') }
      })
      expect(conditions).toEqual([
        { test: '"StringEquals"', variable: '"token.actions.githubusercontent.com:aud"', values: '["sts.amazonaws.com"]' },
        {
          test: '"StringEquals"',
          variable: '"token.actions.githubusercontent.com:sub"',
          values: '["repo:${var.github_repository}:environment:production"]',
        },
      ])
      expect(trust).not.toMatch(/StringLike|\*/)

      // The repository is validated so it can't widen the sub claim.
      const variables = stripLineComments(readTfFile('variables.tf'))
      const repoVar = variables.match(/variable\s+"github_repository"\s*\{[\s\S]*?\n\}/)?.[0] ?? ''
      expect(repoVar).toMatch(/validation\s*\{[\s\S]*can\(regex\("\^\[A-Za-z0-9_\.-\]\+\/\[A-Za-z0-9_\.-\]\+\$"/)
    })
  })

  describe('Immutable Releases & Rollback Safety (ecr.tf, ecs.tf)', () => {
    let ecrContent
    let ecsContent

    beforeAll(() => {
      // Commented-out attributes must not satisfy these checks.
      ecrContent = stripLineComments(readTfFile('ecr.tf'))
      ecsContent = stripLineComments(readTfFile('ecs.tf'))
    })

    it('enforces IMMUTABLE image tags and scan-on-push on the app ECR repository', () => {
      const appRepo = getResourceBlock(ecrContent, 'aws_ecr_repository', 'app')
      expect(appRepo).not.toBeNull()
      expect(appRepo).toMatch(/image_tag_mutability\s*=\s*"IMMUTABLE"/)
      expect(appRepo).not.toMatch(/image_tag_mutability\s*=\s*"MUTABLE"/)
      expect(appRepo).toMatch(/scan_on_push\s*=\s*true/)
    })

    it('retains at least 10 tagged release images in ECR for rollbacks', () => {
      const policy = getResourceBlock(ecrContent, 'aws_ecr_lifecycle_policy', 'app')
      expect(policy).not.toBeNull()
      expect(policy).toMatch(/tagStatus\s*=\s*"tagged"/)
      const match = policy.match(/countType\s*=\s*"imageCountMoreThan"[\s\S]*?countNumber\s*=\s*(\d+)/)
      expect(match).not.toBeNull()
      expect(Number(match[1])).toBeGreaterThanOrEqual(10)
    })

    it('prevents terraform apply from fighting CI over the deployed ECS task definition', () => {
      const service = getResourceBlock(ecsContent, 'aws_ecs_service', 'app')
      expect(service).not.toBeNull()
      expect(service).toMatch(/lifecycle\s*\{[\s\S]*?ignore_changes\s*=\s*\[[^\]]*task_definition[^\]]*\][\s\S]*?\}/)
      expect(service).not.toMatch(/force_new_deployment\s*=\s*true/)

      const taskDef = getResourceBlock(ecsContent, 'aws_ecs_task_definition', 'app')
      expect(taskDef).not.toBeNull()
      expect(taskDef).toMatch(/skip_destroy\s*=\s*true/)

      expect(stripLineComments(readTfFile('terraform.tfvars.example'))).not.toMatch(/image_tag\s*=\s*"latest"/)
    })
  })

  describe('Secrets & Environment Security (ecs.tf, oauth.tf)', () => {
    let ecsContent
    let oauthContent

    beforeAll(() => {
      ecsContent = readTfFile('ecs.tf')
      oauthContent = readTfFile('oauth.tf')
    })

    it('injects sensitive secrets via Secrets Manager ARNs, never in plaintext environment', () => {
      const taskBlock = getResourceBlock(ecsContent, 'aws_ecs_task_definition', 'app')
      expect(taskBlock).not.toBeNull()

      // Environment variables must NOT contain secret values
      expect(taskBlock).not.toMatch(/name\s*=\s*"JWT_SECRET"[\s\S]*value\s*=/)
      expect(taskBlock).not.toMatch(/name\s*=\s*"OAUTH_GOOGLE_CLIENT_SECRET"[\s\S]*value\s*=/)

      // Secrets must be injected via Secrets Manager valueFrom
      expect(taskBlock).not.toContain('JWT_SECRET')
      expect(taskBlock).toContain('aws_secretsmanager_secret.oauth_google.arn')
      expect(taskBlock).toContain('aws_secretsmanager_secret.oauth_microsoft.arn')
      expect(taskBlock).toContain('aws_secretsmanager_secret.oauth_github.arn')
    })

    it('configures lifecycle ignore_changes on secret versions to prevent leaking secrets in terraform state', () => {
      expect(oauthContent).toContain('ignore_changes = [secret_string]')
    })

    it('has no JWT signing secret (sessions are server-side)', () => {
      expect(fs.existsSync(path.join(__dirname, '../../terraform/secrets.tf'))).toBe(false)
    })
  })

  describe('Application KMS key (kms.tf)', () => {
    let kmsContent
    beforeAll(() => {
      kmsContent = readTfFile('kms.tf')
    })

    it('rotates the key and keeps a 30-day deletion window', () => {
      const key = getResourceBlock(kmsContent, 'aws_kms_key', 'app')
      expect(key).toMatch(/enable_key_rotation\s*=\s*true/)
      expect(key).toMatch(/deletion_window_in_days\s*=\s*30/)
    })

    it('passes the key to the app as APP_KMS_KEY_ID', () => {
      expect(readTfFile('ecs.tf')).toMatch(/name = "APP_KMS_KEY_ID", value = aws_kms_key\.app\.arn/)
    })
  })

  describe('DynamoDB Encryption at Rest (dynamodb.tf)', () => {
    let ddbContent
    let tables

    beforeAll(() => {
      ddbContent = readTfFile('dynamodb.tf')
      tables = getResourceBlocks(ddbContent, 'aws_dynamodb_table')
    })

    it('enables server-side encryption across all DynamoDB tables', () => {
      tables.forEach((table) => {
        expect(table.content).toMatch(/server_side_encryption\s*\{[\s\S]*enabled\s*=\s*true[\s\S]*\}/)
      })
    })
  })
})
