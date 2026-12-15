# ── Users table ───────────────────────────────────────────────────────────────

resource "aws_dynamodb_table" "users" {
  name         = "WheelApp_Users"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"

  attribute {
    name = "PK"
    type = "S"
  }

  attribute {
    name = "EmailOrUsername"
    type = "S"
  }

  global_secondary_index {
    name            = "EmailOrUsernameIndex"
    hash_key        = "EmailOrUsername"
    projection_type = "ALL"
  }

  # Unverified signups carry expiresAt (epoch seconds) and are removed after
  # 7 days, so an email address can't be squatted. Verification clears it.
  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  # Encryption at rest with the customer-managed key in kms.tf
  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.dynamodb.arn
  }

  # Backups: restore to any second in the last 35 days. Deletion protection
  # stops a mistaken `terraform destroy` or console click from losing data.
  point_in_time_recovery {
    enabled = true
  }
  deletion_protection_enabled = true

  tags = { Name = "WheelApp_Users" }
}

# ── Wheels table ──────────────────────────────────────────────────────────────

resource "aws_dynamodb_table" "wheels" {
  name         = "WheelApp_Wheels"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"

  attribute {
    name = "PK"
    type = "S"
  }

  # M4: GSI for efficient owner-based queries (replaces full-table Scan)
  attribute {
    name = "ownerId"
    type = "S"
  }

  global_secondary_index {
    name            = "OwnerIdIndex"
    hash_key        = "ownerId"
    projection_type = "ALL"
  }

  # Encryption at rest with the customer-managed key in kms.tf
  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.dynamodb.arn
  }

  # Backups: restore to any second in the last 35 days. Deletion protection
  # stops a mistaken `terraform destroy` or console click from losing data.
  point_in_time_recovery {
    enabled = true
  }
  deletion_protection_enabled = true

  tags = { Name = "WheelApp_Wheels" }
}

# ── Coin Flip table ───────────────────────────────────────────────────────────
# Coin configurations (shareable assets), per-user preferences and flip
# history (PK: COINCFG#<id> | COINPREFS#<userId> | COINFLIP#HISTORY#<userId>;
# COINFLIP#CONFIG#<userId> is the legacy per-user list, converted on use)

resource "aws_dynamodb_table" "coinflip" {
  name         = "WheelApp_CoinFlip"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"

  attribute {
    name = "PK"
    type = "S"
  }

  # Coins a user owns; only COINCFG# items have ownerId, so it stays sparse.
  attribute {
    name = "ownerId"
    type = "S"
  }

  global_secondary_index {
    name            = "OwnerIdIndex"
    hash_key        = "ownerId"
    projection_type = "ALL"
  }

  # Encryption at rest with the customer-managed key in kms.tf
  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.dynamodb.arn
  }

  # Backups: restore to any second in the last 35 days. Deletion protection
  # stops a mistaken `terraform destroy` or console click from losing data.
  point_in_time_recovery {
    enabled = true
  }
  deletion_protection_enabled = true

  tags = { Name = "WheelApp_CoinFlip" }
}

# ── Capacity Plans table ──────────────────────────────────────────────────────
# Team capacity plans, access (reverse index), availability and ownership quota
# (PK: PLAN#<id> | PLANACCESS#<planId>#<userId> | PLANAVAIL#<planId>#<memberId> | PLANQUOTA#<userId>)

resource "aws_dynamodb_table" "capacity_plans" {
  name         = "WheelApp_CapacityPlans"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"

  attribute {
    name = "PK"
    type = "S"
  }

  # Sparse GSI: only PLANACCESS items carry userId ("plans for user" listing)
  attribute {
    name = "userId"
    type = "S"
  }

  global_secondary_index {
    name            = "UserIdIndex"
    hash_key        = "userId"
    projection_type = "ALL"
  }

  # Encryption at rest with the customer-managed key in kms.tf
  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.dynamodb.arn
  }

  # Backups: restore to any second in the last 35 days. Deletion protection
  # stops a mistaken `terraform destroy` or console click from losing data.
  point_in_time_recovery {
    enabled = true
  }
  deletion_protection_enabled = true

  tags = { Name = "WheelApp_CapacityPlans" }
}

# ── Audit table ───────────────────────────────────────────────────────────────
# Append-only record of security and admin actions (security plan H12).
# The app may only Put and Query (iam.tf), so it can't edit or delete history.
# (PK: AUDIT#<ts>#<random>; ScopeIndex: scope "platform" | "user#<id>", ts)

resource "aws_dynamodb_table" "audit" {
  name         = "WheelApp_Audit"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"

  attribute {
    name = "PK"
    type = "S"
  }

  attribute {
    name = "scope"
    type = "S"
  }

  attribute {
    name = "ts"
    type = "S"
  }

  global_secondary_index {
    name            = "ScopeIndex"
    hash_key        = "scope"
    range_key       = "ts"
    projection_type = "ALL"
  }

  # Records expire after 400 days (a year of evidence plus margin).
  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  # Encryption at rest with the customer-managed key in kms.tf
  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.dynamodb.arn
  }

  # Backups: restore to any second in the last 35 days. Deletion protection
  # stops a mistaken `terraform destroy` or console click from losing data.
  point_in_time_recovery {
    enabled = true
  }
  deletion_protection_enabled = true

  tags = { Name = "WheelApp_Audit" }
}

# ── Metrics table ─────────────────────────────────────────────────────────────
# First-party usage metrics. No GSI.
# (PK: DAY#<YYYY-MM-DD> one item per day, a numeric attribute per metric
#      | ACTIVE#<YYYY-MM-DD>#<feature>#<hmac> daily distinct-user markers;
#      later per-org items would use ORGDAY#<orgId>#<YYYY-MM-DD>)
# The app may only Put, Update, Get and BatchGet (iam.tf task_metrics).

resource "aws_dynamodb_table" "metrics" {
  name         = "WheelApp_Metrics"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"

  attribute {
    name = "PK"
    type = "S"
  }

  # DAY# items expire after 400 days, ACTIVE# markers after 2 days.
  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  # Encryption at rest with the customer-managed key in kms.tf
  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.dynamodb.arn
  }

  # Backups: restore to any second in the last 35 days. Deletion protection
  # stops a mistaken `terraform destroy` or console click from losing data.
  point_in_time_recovery {
    enabled = true
  }
  deletion_protection_enabled = true

  tags = { Name = "WheelApp_Metrics" }
}

# ── Organizations table ───────────────────────────────────────────────────────
# Organizations, members, teams, invites, join requests, ownership transfers.
# (PK: ORG#<id> | ORGSLUG#<slug> | ORGQUOTA#<userId> | ORGMEMBER#<orgId>#<userId>
#      | ORGINVITE#<sha256(token)> | ORGJOINREQ#<orgId>#<userId> | ORGTRANSFER#<orgId>)
# OrgIdIndex lists everything in an org; the sparse OrgUserIndex (only items
# with userId) lists a user's memberships and requests. Both use PK as range
# key so one index serves several item types by prefix.

resource "aws_dynamodb_table" "orgs" {
  name         = "WheelApp_Orgs"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"

  attribute {
    name = "PK"
    type = "S"
  }

  attribute {
    name = "orgId"
    type = "S"
  }

  attribute {
    name = "userId"
    type = "S"
  }

  global_secondary_index {
    name            = "OrgIdIndex"
    hash_key        = "orgId"
    range_key       = "PK"
    projection_type = "ALL"
  }

  global_secondary_index {
    name            = "OrgUserIndex"
    hash_key        = "userId"
    range_key       = "PK"
    projection_type = "ALL"
  }

  # Invites, join requests and pending transfers expire on their own.
  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  # Encryption at rest with the customer-managed key in kms.tf
  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.dynamodb.arn
  }

  # Backups: restore to any second in the last 35 days. Deletion protection
  # stops a mistaken `terraform destroy` or console click from losing data.
  point_in_time_recovery {
    enabled = true
  }
  deletion_protection_enabled = true

  tags = { Name = "WheelApp_Orgs" }
}

# ── Access grants table ───────────────────────────────────────────────────────
# Reverse index of who an asset (plan, wheel, coin, host) is shared with:
# GRANT#<type>#<assetId>#<principalKey>. Roles always come from the asset
# item itself; this table only answers "what is shared with me / this team /
# this org" and finds grants to clean up. Written in the same transaction as
# the asset change.

resource "aws_dynamodb_table" "access" {
  name         = "WheelApp_Access"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"

  attribute {
    name = "PK"
    type = "S"
  }

  attribute {
    name = "principalKey"
    type = "S"
  }

  attribute {
    name = "assetKey"
    type = "S"
  }

  attribute {
    name = "ownerOrgKey"
    type = "S"
  }

  global_secondary_index {
    name            = "PrincipalIndex"
    hash_key        = "principalKey"
    range_key       = "assetKey"
    projection_type = "ALL"
  }

  # Sparse: only team/org grants of personal assets, so they can be removed
  # when the owner leaves that organization.
  global_secondary_index {
    name            = "OwnerOrgIndex"
    hash_key        = "ownerOrgKey"
    range_key       = "PK"
    projection_type = "ALL"
  }

  # Encryption at rest with the customer-managed key in kms.tf
  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.dynamodb.arn
  }

  # Backups: restore to any second in the last 35 days. Deletion protection
  # stops a mistaken `terraform destroy` or console click from losing data.
  point_in_time_recovery {
    enabled = true
  }
  deletion_protection_enabled = true

  tags = { Name = "WheelApp_Access" }
}
