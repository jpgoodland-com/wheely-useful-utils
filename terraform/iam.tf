data "aws_iam_policy_document" "ecs_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

# ── Task execution role ───────────────────────────────────────────────────────
# Used by the ECS agent to pull the image from ECR, write CloudWatch logs,
# and fetch the JWT secret from Secrets Manager at task startup.

resource "aws_iam_role" "task_exec" {
  name               = "${var.app_name}-task-exec-role"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume_role.json
}

resource "aws_iam_role_policy_attachment" "task_exec_managed" {
  role       = aws_iam_role.task_exec.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "task_exec_secrets" {
  name = "read-app-secrets"
  role = aws_iam_role.task_exec.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = "secretsmanager:GetSecretValue"
      Resource = [
        aws_secretsmanager_secret.oauth_google.arn,
        aws_secretsmanager_secret.oauth_microsoft.arn,
        aws_secretsmanager_secret.oauth_github.arn,
      ]
    }]
  })
}

# ── Task role ─────────────────────────────────────────────────────────────────
# Assumed by the running container. Grants only the DynamoDB operations the
# app actually uses. No static credentials are ever injected.

resource "aws_iam_role" "task" {
  name               = "${var.app_name}-task-role"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume_role.json
}

resource "aws_iam_role_policy" "task_dynamodb" {
  name = "dynamodb-access"
  role = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "dynamodb:GetItem",
        "dynamodb:BatchGetItem",
        "dynamodb:PutItem",
        "dynamodb:UpdateItem",
        "dynamodb:DeleteItem",
        "dynamodb:ConditionCheckItem",
        "dynamodb:Query",
        "dynamodb:Scan",
      ]
      Resource = [
        aws_dynamodb_table.users.arn,
        "${aws_dynamodb_table.users.arn}/index/*",
        aws_dynamodb_table.wheels.arn,
        "${aws_dynamodb_table.wheels.arn}/index/*",
        aws_dynamodb_table.coinflip.arn,
        "${aws_dynamodb_table.coinflip.arn}/index/*",
        aws_dynamodb_table.capacity_plans.arn,
        "${aws_dynamodb_table.capacity_plans.arn}/index/*",
        aws_dynamodb_table.orgs.arn,
        "${aws_dynamodb_table.orgs.arn}/index/*",
        aws_dynamodb_table.access.arn,
        "${aws_dynamodb_table.access.arn}/index/*",
      ]
    }]
  })
}

# The audit table is append-only for the app: it can add and read records,
# never change or delete them.
resource "aws_iam_role_policy" "task_audit" {
  name = "dynamodb-audit-append-only"
  role = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = ["dynamodb:PutItem", "dynamodb:Query"]
      Resource = [
        aws_dynamodb_table.audit.arn,
        "${aws_dynamodb_table.audit.arn}/index/*",
      ]
    }]
  })
}

# Usage metrics get their own policy and never join task_dynamodb:
# counters and markers are only ever added to or read, never deleted or
# scanned.
resource "aws_iam_role_policy" "task_metrics" {
  name = "dynamodb-metrics"
  role = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem", "dynamodb:BatchGetItem"]
      Resource = aws_dynamodb_table.metrics.arn
    }]
  })
}

# Only GenerateMac on the metrics HMAC key: no VerifyMac, no key management.
resource "aws_iam_role_policy" "task_kms_metrics" {
  name = "kms-metrics-hmac"
  role = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["kms:GenerateMac"]
      Resource = aws_kms_key.metrics_hmac.arn
    }]
  })
}

resource "aws_iam_role_policy" "task_kms" {
  name = "kms-app-secrets"
  role = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["kms:Encrypt", "kms:Decrypt"]
      Resource = aws_kms_key.app.arn
      # Calls without an encryption context are refused, so a ciphertext
      # can't be decrypted outside the record it was made for.
      Condition = {
        Null = { "kms:EncryptionContextKeys" = "false" }
      }
    }]
  })
}

resource "aws_iam_role_policy" "task_kms_dynamodb" {
  name = "kms-dynamodb-tables"
  role = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey*", "kms:DescribeKey"]
      Resource = aws_kms_key.dynamodb.arn
      # Only through DynamoDB, never as a general-purpose key.
      Condition = {
        StringEquals = { "kms:ViaService" = "dynamodb.${var.aws_region}.amazonaws.com" }
      }
    }]
  })
}

resource "aws_iam_role_policy" "task_ses" {
  name = "ses-send-email"
  role = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "ses:SendEmail",
        "ses:SendRawEmail",
      ]
      Resource = "*"
      Condition = {
        StringEquals = {
          "ses:FromAddress" = "no-reply@${var.domain}"
        }
      }
    }]
  })
}

# ── GitHub Actions deploy role (OIDC) ─────────────────────────────────────────
# Least-privilege role assumed by .github/workflows/deploy.yml via GitHub OIDC
# (production environment only). Pushes immutable commit-SHA images to ECR,
# registers new ECS task definition revisions using only the app's task and
# execution roles, updates the service, and waits for stability.

locals {
  github_oidc_url          = "https://token.actions.githubusercontent.com"
  github_oidc_provider_arn = var.create_github_oidc_provider ? aws_iam_openid_connect_provider.github[0].arn : data.aws_iam_openid_connect_provider.github[0].arn
}

resource "aws_iam_openid_connect_provider" "github" {
  count          = var.create_github_oidc_provider ? 1 : 0
  url            = local.github_oidc_url
  client_id_list = ["sts.amazonaws.com"]
  # AWS validates GitHub's certificate chain itself; these are GitHub's published thumbprints.
  thumbprint_list = ["6938fd4d98bab03faadb97b34396831e3780aea1", "1c58a3a8518e8759bf075b76b750d4f2df264fcd"]
}

data "aws_iam_openid_connect_provider" "github" {
  count = var.create_github_oidc_provider ? 0 : 1
  url   = local.github_oidc_url
}

data "aws_iam_policy_document" "github_deploy_assume" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [local.github_oidc_provider_arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${var.github_repository}:environment:production"]
    }
  }
}

resource "aws_iam_role" "github_deploy" {
  name                 = "${var.app_name}-github-deploy-role"
  assume_role_policy   = data.aws_iam_policy_document.github_deploy_assume.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy" "github_deploy" {
  name = "ecs-deploy"
  role = aws_iam_role.github_deploy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "EcrAuth"
        Effect   = "Allow"
        Action   = ["ecr:GetAuthorizationToken"]
        Resource = "*"
      },
      {
        Sid    = "EcrPush"
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:BatchGetImage",
          "ecr:CompleteLayerUpload",
          "ecr:DescribeImages",
          "ecr:GetDownloadUrlForLayer",
          "ecr:InitiateLayerUpload",
          "ecr:PutImage",
          "ecr:UploadLayerPart",
        ]
        Resource = [
          aws_ecr_repository.app.arn,
          aws_ecr_repository.buildcache.arn,
        ]
      },
      {
        Sid    = "EcsTaskDefinition"
        Effect = "Allow"
        Action = [
          "ecs:DescribeTaskDefinition",
          "ecs:RegisterTaskDefinition",
        ]
        Resource = "*"
      },
      {
        Sid    = "EcsServiceDeploy"
        Effect = "Allow"
        Action = [
          "ecs:UpdateService",
          "ecs:DescribeServices",
        ]
        Resource = aws_ecs_service.app.id
      },
      {
        Sid    = "PassTaskRoles"
        Effect = "Allow"
        Action = ["iam:PassRole"]
        Resource = [
          aws_iam_role.task.arn,
          aws_iam_role.task_exec.arn,
        ]
        Condition = {
          StringEquals = {
            "iam:PassedToService" = "ecs-tasks.amazonaws.com"
          }
        }
      },
    ]
  })
}
