# ── Application KMS key ──────────────────────────────────────────────────────
# Customer-managed key for secrets the app stores in DynamoDB (TOTP seeds now,
# SSO client secrets later), used through lib/crypto/secretBox.js. Every call
# must carry an encryption context (see the task_kms policy), which binds each
# ciphertext to the user/record it belongs to.

resource "aws_kms_key" "app" {
  description             = "${var.app_name} application secrets"
  enable_key_rotation     = true
  deletion_window_in_days = 30

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AccountAdministration"
      Effect    = "Allow"
      Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root" }
      Action    = "kms:*"
      Resource  = "*"
    }]
  })

  tags = { Name = "${var.app_name}-app" }
}

resource "aws_kms_alias" "app" {
  name          = "alias/${var.app_name}-app"
  target_key_id = aws_kms_key.app.key_id
}

# Separate key for DynamoDB table encryption, so the app key's
# encryption-context rule stays strict. Only DynamoDB may use it on the
# task's behalf (kms:ViaService in the task_kms_dynamodb policy).
resource "aws_kms_key" "dynamodb" {
  description             = "${var.app_name} DynamoDB tables"
  enable_key_rotation     = true
  deletion_window_in_days = 30

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AccountAdministration"
      Effect    = "Allow"
      Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root" }
      Action    = "kms:*"
      Resource  = "*"
    }]
  })

  tags = { Name = "${var.app_name}-dynamodb" }
}

resource "aws_kms_alias" "dynamodb" {
  name          = "alias/${var.app_name}-dynamodb"
  target_key_id = aws_kms_key.dynamodb.key_id
}

# ── Usage metrics HMAC key (Security option b1) ─────────────────────
# Non-exportable HMAC key. lib/metrics.js derives each day's marker key with
# GenerateMac("metrics:<YYYY-MM-DD>"), so nothing secret is stored in the
# metrics table or its backups, and recomputing a marker needs kms:GenerateMac
# (task role only, logged in CloudTrail). KMS doesn't rotate HMAC keys.
resource "aws_kms_key" "metrics_hmac" {
  description              = "${var.app_name} usage metrics daily HMAC"
  customer_master_key_spec = "HMAC_256"
  key_usage                = "GENERATE_VERIFY_MAC"
  deletion_window_in_days  = 30

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AccountAdministration"
      Effect    = "Allow"
      Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root" }
      Action    = "kms:*"
      Resource  = "*"
    }]
  })

  tags = { Name = "${var.app_name}-metrics-hmac" }
}

resource "aws_kms_alias" "metrics_hmac" {
  name          = "alias/${var.app_name}-metrics-hmac"
  target_key_id = aws_kms_key.metrics_hmac.key_id
}

# ── CloudWatch Logs KMS key ───────────────────────────────────────────────────
# Customer-managed key for the Terraform-managed log groups (app, WAF and ECS
# events), which previously relied on CloudWatch's AWS-owned default
# encryption. Only CloudWatch Logs may use it, and only for this app's log
# groups, through the aws:logs:arn encryption-context condition. The condition
# lists the three group ARNs exactly (ArnEquals), so another group whose name
# merely contains the app name (e.g. a staging group) can't use the key; a new
# log group must be added to local.encrypted_log_group_names. The names are
# built from var.app_name rather than the log group resources, which would
# create a dependency cycle. Disabling or deleting this key stops log
# ingestion into every group that points at it.
locals {
  encrypted_log_group_names = [
    "/ecs/${var.app_name}",
    "aws-waf-logs-${var.app_name}",
    "/aws/events/${var.app_name}-ecs",
  ]
}

resource "aws_kms_key" "logs" {
  description             = "${var.app_name} CloudWatch log groups"
  enable_key_rotation     = true
  deletion_window_in_days = 30

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AccountAdministration"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root" }
        Action    = "kms:*"
        Resource  = "*"
      },
      {
        Sid       = "AllowCloudWatchLogs"
        Effect    = "Allow"
        Principal = { Service = "logs.${var.aws_region}.amazonaws.com" }
        Action    = ["kms:Encrypt*", "kms:Decrypt*", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:Describe*"]
        Resource  = "*"
        Condition = {
          ArnEquals = {
            "kms:EncryptionContext:aws:logs:arn" = [
              for name in local.encrypted_log_group_names :
              "arn:aws:logs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:log-group:${name}"
            ]
          }
        }
      },
    ]
  })

  tags = { Name = "${var.app_name}-logs" }
}

resource "aws_kms_alias" "logs" {
  name          = "alias/${var.app_name}-logs"
  target_key_id = aws_kms_key.logs.key_id
}
