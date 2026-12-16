# ── Monitoring & alerting ─────────────────────────────────────────────────────
# CloudWatch alarms notify the SNS topic below, which emails var.alarm_email.
# Groups: availability, latency & scaling, security & abuse, email reputation,
# database. One dashboard (`<app_name>-operations`) shows the same signals.
#
# Cost (approx.): ~$0.10/month per alarm metric (metric-math alarms count each
# metric they read), $0.30/month per custom metric from
# the log metric filters, and dashboards are free up to 3 per account. The
# Route 53 health check adds ~$1.50/month (basic fee plus the HTTPS
# optional feature). Alarms use static thresholds rather than anomaly
# detection (3x the price, and noisy at low traffic); tune them in
# `locals.alarm` below.

locals {
  alb_dimensions = { LoadBalancer = aws_lb.app.arn_suffix }
  tg_dimensions  = { LoadBalancer = aws_lb.app.arn_suffix, TargetGroup = aws_lb_target_group.app.arn_suffix }
  ecs_dimensions = { ClusterName = aws_ecs_cluster.main.name, ServiceName = aws_ecs_service.app.name }
  alarm_actions  = [aws_sns_topic.alerts.arn]

  # The external-uptime alarm lives in us-east-1 (Route 53 publishes
  # HealthCheckStatus only there) and can notify only a topic in its own
  # region.
  us_east_1_alarm_actions = [aws_sns_topic.alerts_use1.arn]

  # The us-east-1 topic policy must name the exact alarm ARN (confused-deputy
  # guard), and the alarm references the topic ARN for its actions, so the
  # policy referencing the alarm resource would be a dependency cycle. The
  # name is therefore a local both sides share, the same pattern as
  # local.encrypted_log_group_names in kms.tf (security requirement).
  external_uptime_alarm_name = "${var.app_name}-external-uptime"

  # Metric namespace for counts derived from the app's structured logs.
  app_metric_namespace = "WheelApp"

  dynamodb_tables = {
    users          = aws_dynamodb_table.users.name
    wheels         = aws_dynamodb_table.wheels.name
    coinflip       = aws_dynamodb_table.coinflip.name
    capacity_plans = aws_dynamodb_table.capacity_plans.name
  }

  alarm = {
    latency_p95_seconds       = var.alarm_latency_p95_seconds
    requests_per_5min         = var.alarm_requests_per_5min
    target_5xx_percent        = 5
    min_requests_for_5xx_rate = 20
    elb_5xx_per_5min          = 10
    # Was 500, which could never fire on the 301-per-5min scanning
    # burst that motivated it. 200 fires on that burst and
    # stays quiet in normal weeks; re-validate against a fresh 7-day window.
    client_4xx_per_5min      = 200
    cpu_percent              = 80
    memory_percent           = 85
    rate_limited_per_5min    = 10
    login_failures_per_5min  = 25
    app_errors_per_5min      = 10
    ses_sends_per_hour       = var.alarm_ses_sends_per_hour
    ses_bounce_rate          = 0.05  # SES puts accounts under review at 10%
    ses_complaint_rate       = 0.001 # SES puts accounts under review at 0.5%
    dynamodb_throttles       = 10
    login_throttled_per_5min = 20
    csrf_blocked_per_5min    = 50
    # WAF blocks never reach the target-4xx metric (WAF answers
    # before the target does), so alarm on BlockedRequests directly. The
    # Rule dimension takes each rule's visibility_config metric_name.
    waf_auth_blocked_per_5min = 25
    # Interim: re-tune from a 7-day WAF baseline (phase 2).
    waf_blocked_spike_per_5min = 300
    spot_interruptions_per_day = 6
    # ACM renews managed certificates automatically between 60 and 45 days
    # before expiry; 30 leaves real headroom (security requirement).
    cert_days_to_expiry = 30
  }
}

# ── Notifications ─────────────────────────────────────────────────────────────

# Not KMS-encrypted: CloudWatch can't publish to topics using the AWS-managed
# SNS key, and alarm messages contain no user data.
resource "aws_sns_topic" "alerts" {
  name = "${var.app_name}-alerts"

  tags = { Name = "${var.app_name}-alerts" }
}

# AWS emails a confirmation link to this address; alerts arrive once it's confirmed.
resource "aws_sns_topic_subscription" "alerts_email" {
  count     = var.alarm_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

# Lets CloudWatch alarms and EventBridge rules in this account publish.
resource "aws_sns_topic_policy" "alerts" {
  arn = aws_sns_topic.alerts.arn

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AllowAlarmAndEventPublish"
      Effect    = "Allow"
      Principal = { Service = ["cloudwatch.amazonaws.com", "events.amazonaws.com"] }
      Action    = "sns:Publish"
      Resource  = aws_sns_topic.alerts.arn
      Condition = { StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id } }
    }]
  })
}

# ── External uptime check ───────────────────────────────────────────
#
# The only check that sees the site the way a user does — through DNS, TLS and
# routing. Every other alarm watches metrics from inside AWS, so a broken
# certificate, a DNS change or an ALB that stops routing could otherwise fire
# nothing. Route 53 publishes HealthCheckStatus only in us-east-1, and an
# alarm can notify only a topic in its own region, so the alarm and its SNS
# topic live there. The health check itself is region-agnostic and is created
# with the default provider. No string matching: /api/health returns 200 and
# Route 53 counts 2xx/3xx as healthy.

resource "aws_route53_health_check" "app" {
  fqdn              = var.domain
  port              = 443
  type              = "HTTPS"
  resource_path     = "/api/health"
  request_interval  = 30
  failure_threshold = 3
  measure_latency   = false
  enable_sni        = true

  tags = { Name = "${var.app_name}-uptime" }
}

# Not KMS-encrypted, same as the app-region topic above: CloudWatch alarms
# cannot publish to a topic using the AWS-managed SNS key (alias/aws/sns) —
# its key policy is immutable and does not grant cloudwatch.amazonaws.com
# kms:Decrypt — and the messages carry only transient, public uptime status
# (security requirement). Do not add kms_master_key_id = "alias/aws/sns".
resource "aws_sns_topic" "alerts_use1" {
  provider = aws.us_east_1
  name     = "${var.app_name}-alerts-use1"

  tags = { Name = "${var.app_name}-alerts-use1" }
}

# AWS emails a confirmation link to this address; us-east-1 alerts arrive once
# it's confirmed. This subscription needs its own confirmation after the first
# apply, separate from the app-region one (runbook: README, Monitoring).
resource "aws_sns_topic_subscription" "alerts_email_use1" {
  provider  = aws.us_east_1
  count     = var.alarm_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.alerts_use1.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

# Least-privilege publish policy (security requirement):
# - Allow sns:Publish to cloudwatch.amazonaws.com only. No EventBridge rules
#   target this topic, so events.amazonaws.com is not granted.
# - Resource is the exact topic ARN, never "*".
# - Confused-deputy guards: aws:SourceAccount pins the account, and ArnEquals
#   on aws:SourceArn pins the exact us-east-1 alarm ARN (built from
#   local.external_uptime_alarm_name to avoid a dependency cycle with the
#   alarm's actions, the same pattern as kms.tf). ArnLike with a wildcard is
#   deliberately not used.
# - DenyInsecureTransport rejects any publish not over TLS.
resource "aws_sns_topic_policy" "alerts_use1" {
  provider = aws.us_east_1
  arn      = aws_sns_topic.alerts_use1.arn

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AllowAlarmPublish"
        Effect    = "Allow"
        Principal = { Service = "cloudwatch.amazonaws.com" }
        Action    = "sns:Publish"
        Resource  = aws_sns_topic.alerts_use1.arn
        Condition = {
          StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
          ArnEquals    = { "aws:SourceArn" = "arn:aws:cloudwatch:us-east-1:${data.aws_caller_identity.current.account_id}:alarm:${local.external_uptime_alarm_name}" }
        }
      },
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "sns:Publish"
        Resource  = aws_sns_topic.alerts_use1.arn
        Condition = {
          Bool = { "aws:SecureTransport" = "false" }
        }
      },
    ]
  })
}

# HealthCheckStatus is 1 while healthy; Minimum < 1 means the check failed.
# Missing data means the health check stopped reporting (deleted or broken),
# which is treated as down — the same fail-closed rule as no_healthy_targets.
resource "aws_cloudwatch_metric_alarm" "external_uptime" {
  provider            = aws.us_east_1
  alarm_name          = local.external_uptime_alarm_name
  alarm_description   = "The Route 53 health check can no longer reach https://${var.domain}/api/health from outside AWS: DNS, the TLS certificate or routing may be broken. This alarm lives in us-east-1 and emails the ${var.app_name}-alerts-use1 topic."
  namespace           = "AWS/Route53"
  metric_name         = "HealthCheckStatus"
  dimensions          = { HealthCheckId = aws_route53_health_check.app.id }
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 2
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "breaching"
  alarm_actions       = local.us_east_1_alarm_actions
  ok_actions          = local.us_east_1_alarm_actions
}

# An expired or misvalidated certificate breaks TLS for every visitor without
# any internal alarm firing. ACM publishes DaysToExpiry twice a day and stops
# publishing once a certificate expires, so missing data is treated as a
# problem here (fail-closed, security requirement). The certificate lives
# in the app region, so this alarm does too, on the app-region topic.
resource "aws_cloudwatch_metric_alarm" "certificate_expiry" {
  alarm_name          = "${var.app_name}-certificate-expiry"
  alarm_description   = "The ACM certificate for ${var.domain} expires in fewer than ${local.alarm.cert_days_to_expiry} days. ACM renews managed certificates automatically; if this fires, check the DNS validation records in route53.tf."
  namespace           = "AWS/CertificateManager"
  metric_name         = "DaysToExpiry"
  dimensions          = { CertificateArn = aws_acm_certificate.app.arn }
  statistic           = "Minimum"
  period              = 86400
  evaluation_periods  = 1
  comparison_operator = "LessThanThreshold"
  threshold           = local.alarm.cert_days_to_expiry
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# ── Availability ──────────────────────────────────────────────────────────────

resource "aws_cloudwatch_metric_alarm" "no_healthy_targets" {
  alarm_name          = "${var.app_name}-no-healthy-targets"
  alarm_description   = "No healthy app tasks behind the load balancer: the site is down. Check ECS service events and task logs."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HealthyHostCount"
  dimensions          = local.tg_dimensions
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  datapoints_to_alarm = 2
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "unhealthy_targets" {
  alarm_name          = "${var.app_name}-unhealthy-targets"
  alarm_description   = "A task has failed load balancer health checks for 5 minutes."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "UnHealthyHostCount"
  dimensions          = local.tg_dimensions
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 5
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "elb_5xx" {
  alarm_name          = "${var.app_name}-load-balancer-5xx"
  alarm_description   = "The load balancer itself is returning 5xx errors (502/503/504), usually because no task can serve requests."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_ELB_5XX_Count"
  dimensions          = local.alb_dimensions
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.alarm.elb_5xx_per_5min
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "target_5xx_rate" {
  alarm_name          = "${var.app_name}-app-5xx-rate"
  alarm_description   = "More than ${local.alarm.target_5xx_percent}% of requests are failing with app 5xx errors (only counted above ${local.alarm.min_requests_for_5xx_rate} requests per 5 minutes)."
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.alarm.target_5xx_percent
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions

  metric_query {
    id          = "rate"
    expression  = "IF(requests >= ${local.alarm.min_requests_for_5xx_rate}, 100 * errors / requests, 0)"
    label       = "App 5xx %"
    return_data = true
  }

  metric_query {
    id = "errors"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "HTTPCode_Target_5XX_Count"
      dimensions  = local.alb_dimensions
      stat        = "Sum"
      period      = 300
    }
  }

  metric_query {
    id = "requests"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "RequestCount"
      dimensions  = local.alb_dimensions
      stat        = "Sum"
      period      = 300
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "app_errors" {
  alarm_name          = "${var.app_name}-app-errors"
  alarm_description   = "The app is logging errors at an unusual rate. See the 'Recent errors' widget on the dashboard."
  namespace           = local.app_metric_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.app_errors.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.alarm.app_errors_per_5min
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# ── Latency, traffic & scaling ────────────────────────────────────────────────

resource "aws_cloudwatch_metric_alarm" "latency_p95" {
  alarm_name          = "${var.app_name}-latency-p95"
  alarm_description   = "95th percentile response time has been above ${local.alarm.latency_p95_seconds}s for 10 minutes. Consider more CPU/memory or tasks."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "TargetResponseTime"
  dimensions          = local.alb_dimensions
  extended_statistic  = "p95"
  period              = 300
  evaluation_periods  = 2
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.alarm.latency_p95_seconds
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "request_spike" {
  alarm_name          = "${var.app_name}-request-spike"
  alarm_description   = "More than ${local.alarm.requests_per_5min} requests in 5 minutes. Could be a traffic surge (consider scaling) or a flood; compare with the rate-limited clients alarm."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "RequestCount"
  dimensions          = local.alb_dimensions
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.alarm.requests_per_5min
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "ecs_cpu_high" {
  alarm_name          = "${var.app_name}-cpu-high"
  alarm_description   = "Average task CPU above ${local.alarm.cpu_percent}% for 10 minutes. Consider raising task_cpu or desired_count."
  namespace           = "AWS/ECS"
  metric_name         = "CPUUtilization"
  dimensions          = local.ecs_dimensions
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.alarm.cpu_percent
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "ecs_memory_high" {
  alarm_name          = "${var.app_name}-memory-high"
  alarm_description   = "Average task memory above ${local.alarm.memory_percent}% for 10 minutes. Tasks are killed when they run out; consider raising task_memory."
  namespace           = "AWS/ECS"
  metric_name         = "MemoryUtilization"
  dimensions          = local.ecs_dimensions
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.alarm.memory_percent
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# ── Security & abuse ──────────────────────────────────────────────────────────
# The app logs one JSON line per security event (lib/securityLog.js). These
# filters count them; the metrics have no dimensions to keep it to one custom
# metric each. Use the dashboard's log widget to see tiers and client IPs.

resource "aws_cloudwatch_log_metric_filter" "rate_limited" {
  name           = "${var.app_name}-rate-limited"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.securityEvent = \"rate_limited\" }"

  metric_transformation {
    name          = "RateLimitedClients"
    namespace     = local.app_metric_namespace
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_log_metric_filter" "login_failed" {
  name           = "${var.app_name}-login-failed"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.securityEvent = \"login_failed\" }"

  metric_transformation {
    name          = "LoginFailures"
    namespace     = local.app_metric_namespace
    value         = "1"
    default_value = "0"
  }
}

# Cross-site requests refused by proxy.js (security plan M2).
resource "aws_cloudwatch_log_metric_filter" "csrf_blocked" {
  name           = "${var.app_name}-csrf-blocked"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.securityEvent = \"csrf_blocked\" }"

  metric_transformation {
    name          = "CsrfBlocked"
    namespace     = local.app_metric_namespace
    value         = "1"
    default_value = "0"
  }
}

# Sign-ins refused by the shared per-IP / per-account limits (security plan H2).
resource "aws_cloudwatch_log_metric_filter" "login_throttled" {
  name           = "${var.app_name}-login-throttled"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.securityEvent = \"login_throttled\" }"

  metric_transformation {
    name          = "LoginThrottled"
    namespace     = local.app_metric_namespace
    value         = "1"
    default_value = "0"
  }
}

# Account security changes: sessions signed out, passwords changed, MFA
# factors added or removed. One metric for the dashboard; the audit table has
# the per-user detail.
resource "aws_cloudwatch_log_metric_filter" "account_security_changes" {
  name           = "${var.app_name}-account-security-changes"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.securityEvent = \"sessions_revoked\" || $.securityEvent = \"password_changed\" || $.securityEvent = \"mfa_changed\" }"

  metric_transformation {
    name          = "AccountSecurityChanges"
    namespace     = local.app_metric_namespace
    value         = "1"
    default_value = "0"
  }
}

# Organization members removed, ownership transferred, organizations deleted.
resource "aws_cloudwatch_log_metric_filter" "org_security_changes" {
  name           = "${var.app_name}-org-security-changes"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.securityEvent = \"org_member_removed\" || $.securityEvent = \"org_ownership_transferred\" || $.securityEvent = \"org_deleted\" }"

  metric_transformation {
    name          = "OrgSecurityChanges"
    namespace     = local.app_metric_namespace
    value         = "1"
    default_value = "0"
  }
}

# Platform admin granted or removed (alarmed on every occurrence).
resource "aws_cloudwatch_log_metric_filter" "admin_role_changed" {
  name           = "${var.app_name}-admin-role-changed"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.securityEvent = \"admin_role_changed\" }"

  metric_transformation {
    name          = "AdminRoleChanges"
    namespace     = local.app_metric_namespace
    value         = "1"
    default_value = "0"
  }
}

# The audit table refused a record (alarmed on every occurrence: the trail
# then only exists in CloudWatch Logs).
resource "aws_cloudwatch_log_metric_filter" "audit_write_failed" {
  name           = "${var.app_name}-audit-write-failed"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.securityEvent = \"audit_write_failed\" }"

  metric_transformation {
    name          = "AuditWriteFailures"
    namespace     = local.app_metric_namespace
    value         = "1"
    default_value = "0"
  }
}

# Usage metrics are best effort: failures are counted, not alarmed.
resource "aws_cloudwatch_log_metric_filter" "metrics_write_failed" {
  name           = "${var.app_name}-metrics-write-failed"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.securityEvent = \"metrics_write_failed\" }"

  metric_transformation {
    name          = "MetricsWriteFailures"
    namespace     = local.app_metric_namespace
    value         = "1"
    default_value = "0"
  }
}

# Route handlers log unexpected failures with logError (lib/errorLog.js),
# one JSON line per failure, so this counts failures rather than log lines.
# Unstructured lines (multi-line stack traces, Next.js messages from bot
# probes) don't count. An uncaught route error still shows up as a target 5xx
# (target_5xx_rate) and in the "Unstructured error lines" dashboard widget.
resource "aws_cloudwatch_log_metric_filter" "app_errors" {
  name           = "${var.app_name}-app-errors"
  log_group_name = aws_cloudwatch_log_group.app.name
  pattern        = "{ $.level = \"error\" }"

  metric_transformation {
    name          = "AppErrors"
    namespace     = local.app_metric_namespace
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "rate_limited_clients" {
  alarm_name          = "${var.app_name}-rate-limited-clients"
  alarm_description   = "Many clients are hitting rate limits: possible DDoS, scraping or a misbehaving integration. Check the security events widget for IPs and tiers."
  namespace           = local.app_metric_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.rate_limited.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.alarm.rate_limited_per_5min
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "login_failures" {
  alarm_name          = "${var.app_name}-login-failures"
  alarm_description   = "Unusually many failed logins: possible credential stuffing or brute force."
  namespace           = local.app_metric_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.login_failed.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.alarm.login_failures_per_5min
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "login_throttled" {
  alarm_name          = "${var.app_name}-login-throttled"
  alarm_description   = "Many sign-ins refused by the per-IP or per-account limits: likely password spraying or brute force."
  namespace           = local.app_metric_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.login_throttled.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.alarm.login_throttled_per_5min
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "csrf_blocked" {
  alarm_name          = "${var.app_name}-csrf-blocked"
  alarm_description   = "Many cross-site requests refused: a page somewhere is trying to act on users' behalf."
  namespace           = local.app_metric_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.csrf_blocked.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.alarm.csrf_blocked_per_5min
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "admin_role_changes" {
  alarm_name          = "${var.app_name}-admin-role-changes"
  alarm_description   = "A platform admin was granted or removed. Check the audit log that it was expected."
  namespace           = local.app_metric_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.admin_role_changed.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "audit_write_failures" {
  alarm_name          = "${var.app_name}-audit-write-failures"
  alarm_description   = "Audit records couldn't be written to WheelApp_Audit. They're still in CloudWatch Logs; fix the table or IAM policy."
  namespace           = local.app_metric_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.audit_write_failed.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "client_4xx_spike" {
  alarm_name          = "${var.app_name}-client-4xx-spike"
  alarm_description   = "Many 4xx responses (not found, unauthorized, rate limited): possible vulnerability scanning or probing."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_4XX_Count"
  dimensions          = local.alb_dimensions
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.alarm.client_4xx_per_5min
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# WAF blocks are answered before the target does, so they never show
# up in HTTPCode_Target_4XX_Count above. Alarm on the WAF's own
# BlockedRequests metric instead. The Rule dimension takes each rule's
# visibility_config metric_name (terraform/waf.tf); "ALL" sums every rule in
# the web ACL. Blocked requests are logged to aws-waf-logs-<app_name> (BLOCK
# actions only); the dashboard has WAF widgets for the URIs and client IPs.

resource "aws_cloudwatch_metric_alarm" "waf_auth_rate_blocked" {
  alarm_name        = "${var.app_name}-waf-auth-rate-blocked"
  alarm_description = "The WAF rate-auth rule is blocking clients at an unusual rate (at least ${local.alarm.waf_auth_blocked_per_5min} blocks in 5 minutes on /api/auth/*): possible credential stuffing or a misbehaving integration. Check the WAF dashboard widgets for the IPs and URIs."
  namespace         = "AWS/WAFV2"
  metric_name       = "BlockedRequests"
  dimensions = {
    WebACL = "${var.app_name}-web-acl"
    Rule   = "${var.app_name}-rate-auth"
    Region = var.aws_region
  }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.alarm.waf_auth_blocked_per_5min
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "waf_blocked_spike" {
  # Interim threshold: re-tune from a 7-day WAF baseline (phase 2).
  alarm_name        = "${var.app_name}-waf-blocked-spike"
  alarm_description = "WAF blocked at least ${local.alarm.waf_blocked_spike_per_5min} requests in 5 minutes across all rules: possible scanning or an attack. Interim threshold, to be re-tuned from the 7-day baseline. See the WAF dashboard widgets for the rules, URIs and clients."
  namespace         = "AWS/WAFV2"
  metric_name       = "BlockedRequests"
  dimensions = {
    WebACL = "${var.app_name}-web-acl"
    Rule   = "ALL"
    Region = var.aws_region
  }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.alarm.waf_blocked_spike_per_5min
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# ── Email (signup / password-reset spam and sender reputation) ────────────────
# SES metrics are account-wide for the region.

resource "aws_cloudwatch_metric_alarm" "ses_send_spike" {
  alarm_name          = "${var.app_name}-email-send-spike"
  alarm_description   = "More than ${local.alarm.ses_sends_per_hour} emails sent in an hour: possible signup, invite or password-reset spam."
  namespace           = "AWS/SES"
  metric_name         = "Send"
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.alarm.ses_sends_per_hour
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "ses_bounce_rate" {
  alarm_name          = "${var.app_name}-email-bounce-rate"
  alarm_description   = "SES bounce rate is at or above ${local.alarm.ses_bounce_rate * 100}%. Fake signups are the usual cause; AWS may pause sending if it keeps rising."
  namespace           = "AWS/SES"
  metric_name         = "Reputation.BounceRate"
  statistic           = "Maximum"
  period              = 900
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.alarm.ses_bounce_rate
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "ses_complaint_rate" {
  alarm_name          = "${var.app_name}-email-complaint-rate"
  alarm_description   = "SES complaint (marked-as-spam) rate is at or above ${local.alarm.ses_complaint_rate * 100}%. AWS may pause sending if it keeps rising."
  namespace           = "AWS/SES"
  metric_name         = "Reputation.ComplaintRate"
  statistic           = "Maximum"
  period              = 900
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.alarm.ses_complaint_rate
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# ── Database ──────────────────────────────────────────────────────────────────

resource "aws_cloudwatch_metric_alarm" "dynamodb_throttles" {
  alarm_name          = "${var.app_name}-dynamodb-throttles"
  alarm_description   = "DynamoDB is throttling requests across the app's tables. On-demand tables rarely throttle, so this usually means a sudden burst or hot key."
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.alarm.dynamodb_throttles
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions

  metric_query {
    id          = "total"
    expression  = "SUM([${join(", ", flatten([for k in keys(local.dynamodb_tables) : ["r_${k}", "w_${k}"]]))}])"
    label       = "Throttled events (all tables)"
    return_data = true
  }

  dynamic "metric_query" {
    for_each = local.dynamodb_tables
    content {
      id = "r_${metric_query.key}"
      metric {
        namespace   = "AWS/DynamoDB"
        metric_name = "ReadThrottleEvents"
        dimensions  = { TableName = metric_query.value }
        stat        = "Sum"
        period      = 300
      }
    }
  }

  dynamic "metric_query" {
    for_each = local.dynamodb_tables
    content {
      id = "w_${metric_query.key}"
      metric {
        namespace   = "AWS/DynamoDB"
        metric_name = "WriteThrottleEvents"
        dimensions  = { TableName = metric_query.value }
        stat        = "Sum"
        period      = 300
      }
    }
  }
}

# ── ECS events ────────────────────────────────────────────────────────────────
# Crashed containers, failed starts and failed deployments, sent as they happen.
# Tasks stopped by normal deployments and scaling are ignored. Fargate Spot
# interruptions are not emailed one by one: with two tasks ECS replaces
# the interrupted one without users noticing, and no-healthy-targets fires if it
# can't. They are logged below, and spot_interruptions alarms if they get frequent.

resource "aws_cloudwatch_event_rule" "ecs_task_stopped" {
  name        = "${var.app_name}-task-stopped"
  description = "App task stopped unexpectedly (crash or failed start)"

  event_pattern = jsonencode({
    source      = ["aws.ecs"]
    detail-type = ["ECS Task State Change"]
    detail = {
      clusterArn = [aws_ecs_cluster.main.arn]
      lastStatus = ["STOPPED"]
      stopCode   = ["EssentialContainerExited", "TaskFailedToStart"]
    }
  })
}

resource "aws_cloudwatch_event_target" "ecs_task_stopped" {
  rule = aws_cloudwatch_event_rule.ecs_task_stopped.name
  arn  = aws_sns_topic.alerts.arn

  input_transformer {
    input_paths = {
      stopCode = "$.detail.stopCode"
      reason   = "$.detail.stoppedReason"
      task     = "$.detail.taskArn"
      time     = "$.time"
    }
    input_template = "\"${var.app_name}: a task stopped unexpectedly at <time> (<stopCode>): <reason>. ECS starts a replacement automatically; the no-healthy-targets alarm fires if it can't. Task: <task>\""
  }
}

# Every stopped task, including deployments and scale-ins, written to CloudWatch
# Logs. ECS keeps stopped tasks for only about an hour, so this is where to look
# up stoppedReason afterwards.
resource "aws_cloudwatch_log_group" "ecs_events" {
  name              = "/aws/events/${var.app_name}-ecs"
  retention_in_days = 365
  kms_key_id        = aws_kms_key.logs.arn
}

resource "aws_cloudwatch_event_rule" "ecs_task_stopped_log" {
  name        = "${var.app_name}-task-stopped-log"
  description = "Log every stopped app task with its stop code and reason"

  event_pattern = jsonencode({
    source      = ["aws.ecs"]
    detail-type = ["ECS Task State Change"]
    detail = {
      clusterArn = [aws_ecs_cluster.main.arn]
      lastStatus = ["STOPPED"]
    }
  })
}

resource "aws_cloudwatch_event_target" "ecs_task_stopped_log" {
  rule = aws_cloudwatch_event_rule.ecs_task_stopped_log.name
  arn  = aws_cloudwatch_log_group.ecs_events.arn
}

# Counts Spot interruptions from the stopped-task log. One now and then is
# normal; many in a day means capacity in the region is tight.
resource "aws_cloudwatch_log_metric_filter" "spot_interruptions" {
  name           = "${var.app_name}-spot-interruptions"
  log_group_name = aws_cloudwatch_log_group.ecs_events.name
  pattern        = "{ $.detail.stopCode = \"SpotInterruption\" }"

  metric_transformation {
    name          = "SpotInterruptions"
    namespace     = local.app_metric_namespace
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "spot_interruptions" {
  alarm_name          = "${var.app_name}-spot-interruptions"
  alarm_description   = "More than ${local.alarm.spot_interruptions_per_day} Fargate Spot interruptions in 24 hours. Tasks are being replaced, but Spot capacity is tight; consider adding a FARGATE base to the capacity provider strategy. Reasons are in ${aws_cloudwatch_log_group.ecs_events.name}."
  namespace           = local.app_metric_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.spot_interruptions.metric_transformation[0].name
  statistic           = "Sum"
  period              = 86400
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = local.alarm.spot_interruptions_per_day
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# EventBridge writes to CloudWatch Logs through the log group's resource
# policy, not an IAM role.
resource "aws_cloudwatch_log_resource_policy" "ecs_events" {
  policy_name = "${var.app_name}-ecs-events"

  policy_document = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AllowEventBridgeToWriteEcsEvents"
      Effect    = "Allow"
      Principal = { Service = ["events.amazonaws.com", "delivery.logs.amazonaws.com"] }
      Action    = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource  = "${aws_cloudwatch_log_group.ecs_events.arn}:*"
    }]
  })
}

resource "aws_cloudwatch_event_rule" "ecs_deployment_failed" {
  name        = "${var.app_name}-deployment-failed"
  description = "App deployment failed and was rolled back"

  event_pattern = jsonencode({
    source      = ["aws.ecs"]
    detail-type = ["ECS Deployment State Change"]
    resources   = [aws_ecs_service.app.id]
    detail      = { eventName = ["SERVICE_DEPLOYMENT_FAILED"] }
  })
}

resource "aws_cloudwatch_event_target" "ecs_deployment_failed" {
  rule = aws_cloudwatch_event_rule.ecs_deployment_failed.name
  arn  = aws_sns_topic.alerts.arn

  input_transformer {
    input_paths = {
      reason = "$.detail.reason"
      time   = "$.time"
    }
    input_template = "\"${var.app_name}: a deployment failed at <time> and was rolled back to the previous version: <reason>\""
  }
}

# ── Dashboard ─────────────────────────────────────────────────────────────────

locals {
  dashboard_region = var.aws_region
  alb_metric       = ["LoadBalancer", aws_lb.app.arn_suffix]
  tg_metric        = ["TargetGroup", aws_lb_target_group.app.arn_suffix, "LoadBalancer", aws_lb.app.arn_suffix]
  ecs_metric       = ["ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.app.name]

  dashboard_widgets = [
    {
      type = "text", x = 0, y = 0, width = 24, height = 2
      properties = {
        markdown = "## ${var.app_name} operations\nAlarms email the `${aws_sns_topic.alerts.name}` SNS topic, except the external-uptime alarm, which emails `${aws_sns_topic.alerts_use1.name}` (it lives in us-east-1, where Route 53 publishes HealthCheckStatus). Thresholds live in `terraform/monitoring.tf` (`locals.alarm`)."
      }
    },
    {
      type = "alarm", x = 0, y = 2, width = 24, height = 4
      properties = {
        title = "Alarm status"
        # Alarm widgets take full alarm ARNs, so the us-east-1 external-uptime
        # alarm shows here alongside the app-region ones.
        alarms = [
          aws_cloudwatch_metric_alarm.external_uptime.arn,
          aws_cloudwatch_metric_alarm.certificate_expiry.arn,
          aws_cloudwatch_metric_alarm.no_healthy_targets.arn,
          aws_cloudwatch_metric_alarm.unhealthy_targets.arn,
          aws_cloudwatch_metric_alarm.elb_5xx.arn,
          aws_cloudwatch_metric_alarm.target_5xx_rate.arn,
          aws_cloudwatch_metric_alarm.app_errors.arn,
          aws_cloudwatch_metric_alarm.latency_p95.arn,
          aws_cloudwatch_metric_alarm.request_spike.arn,
          aws_cloudwatch_metric_alarm.ecs_cpu_high.arn,
          aws_cloudwatch_metric_alarm.ecs_memory_high.arn,
          aws_cloudwatch_metric_alarm.rate_limited_clients.arn,
          aws_cloudwatch_metric_alarm.login_failures.arn,
          aws_cloudwatch_metric_alarm.login_throttled.arn,
          aws_cloudwatch_metric_alarm.csrf_blocked.arn,
          aws_cloudwatch_metric_alarm.admin_role_changes.arn,
          aws_cloudwatch_metric_alarm.audit_write_failures.arn,
          aws_cloudwatch_metric_alarm.client_4xx_spike.arn,
          aws_cloudwatch_metric_alarm.waf_auth_rate_blocked.arn,
          aws_cloudwatch_metric_alarm.waf_blocked_spike.arn,
          aws_cloudwatch_metric_alarm.ses_send_spike.arn,
          aws_cloudwatch_metric_alarm.ses_bounce_rate.arn,
          aws_cloudwatch_metric_alarm.ses_complaint_rate.arn,
          aws_cloudwatch_metric_alarm.dynamodb_throttles.arn,
          aws_cloudwatch_metric_alarm.spot_interruptions.arn,
        ]
      }
    },
    {
      type = "metric", x = 0, y = 6, width = 12, height = 6
      properties = {
        title  = "Requests and responses"
        region = local.dashboard_region
        stat   = "Sum"
        period = 300
        view   = "timeSeries"
        metrics = [
          concat(["AWS/ApplicationELB", "RequestCount"], local.alb_metric, [{ label = "Requests" }]),
          concat(["AWS/ApplicationELB", "HTTPCode_Target_2XX_Count"], local.alb_metric, [{ label = "2xx" }]),
          concat(["AWS/ApplicationELB", "HTTPCode_Target_4XX_Count"], local.alb_metric, [{ label = "4xx" }]),
          concat(["AWS/ApplicationELB", "HTTPCode_Target_5XX_Count"], local.alb_metric, [{ label = "App 5xx" }]),
          concat(["AWS/ApplicationELB", "HTTPCode_ELB_5XX_Count"], local.alb_metric, [{ label = "Load balancer 5xx" }]),
        ]
      }
    },
    {
      type = "metric", x = 12, y = 6, width = 12, height = 6
      properties = {
        title  = "Response time (seconds)"
        region = local.dashboard_region
        period = 300
        view   = "timeSeries"
        metrics = [
          concat(["AWS/ApplicationELB", "TargetResponseTime"], local.alb_metric, [{ stat = "p50", label = "p50" }]),
          concat(["AWS/ApplicationELB", "TargetResponseTime"], local.alb_metric, [{ stat = "p95", label = "p95" }]),
          concat(["AWS/ApplicationELB", "TargetResponseTime"], local.alb_metric, [{ stat = "p99", label = "p99" }]),
        ]
        annotations = { horizontal = [{ label = "p95 alarm", value = local.alarm.latency_p95_seconds }] }
      }
    },
    {
      type = "metric", x = 0, y = 12, width = 8, height = 6
      properties = {
        title  = "Healthy tasks"
        region = local.dashboard_region
        stat   = "Minimum"
        period = 60
        view   = "timeSeries"
        metrics = [
          concat(["AWS/ApplicationELB", "HealthyHostCount"], local.tg_metric, [{ label = "Healthy" }]),
          concat(["AWS/ApplicationELB", "UnHealthyHostCount"], local.tg_metric, [{ stat = "Maximum", label = "Unhealthy" }]),
        ]
        yAxis = { left = { min = 0 } }
      }
    },
    {
      type = "metric", x = 8, y = 12, width = 8, height = 6
      properties = {
        title  = "Task CPU and memory (%)"
        region = local.dashboard_region
        stat   = "Average"
        period = 300
        view   = "timeSeries"
        metrics = [
          concat(["AWS/ECS", "CPUUtilization"], local.ecs_metric, [{ label = "CPU" }]),
          concat(["AWS/ECS", "MemoryUtilization"], local.ecs_metric, [{ label = "Memory" }]),
        ]
        yAxis = { left = { min = 0, max = 100 } }
      }
    },
    {
      type = "metric", x = 16, y = 12, width = 8, height = 6
      properties = {
        title  = "Security events"
        region = local.dashboard_region
        stat   = "Sum"
        period = 300
        view   = "timeSeries"
        metrics = [
          [local.app_metric_namespace, "RateLimitedClients", { label = "Rate-limited clients" }],
          [local.app_metric_namespace, "LoginFailures", { label = "Failed logins" }],
          [local.app_metric_namespace, "AppErrors", { label = "App errors" }],
        ]
      }
    },
    {
      type = "metric", x = 0, y = 18, width = 12, height = 6
      properties = {
        title  = "Email (SES)"
        region = local.dashboard_region
        period = 3600
        view   = "timeSeries"
        metrics = [
          ["AWS/SES", "Send", { stat = "Sum", label = "Sent per hour" }],
          ["AWS/SES", "Reputation.BounceRate", { stat = "Maximum", label = "Bounce rate", yAxis = "right" }],
          ["AWS/SES", "Reputation.ComplaintRate", { stat = "Maximum", label = "Complaint rate", yAxis = "right" }],
        ]
      }
    },
    {
      type = "metric", x = 12, y = 18, width = 12, height = 6
      properties = {
        title  = "DynamoDB capacity used and throttles"
        region = local.dashboard_region
        stat   = "Sum"
        period = 300
        view   = "timeSeries"
        metrics = concat(
          [for k, t in local.dynamodb_tables : ["AWS/DynamoDB", "ConsumedReadCapacityUnits", "TableName", t, { label = "${t} reads" }]],
          [for k, t in local.dynamodb_tables : ["AWS/DynamoDB", "ConsumedWriteCapacityUnits", "TableName", t, { label = "${t} writes" }]],
          [for k, t in local.dynamodb_tables : ["AWS/DynamoDB", "ReadThrottleEvents", "TableName", t, { label = "${t} read throttles", yAxis = "right" }]],
          [for k, t in local.dynamodb_tables : ["AWS/DynamoDB", "WriteThrottleEvents", "TableName", t, { label = "${t} write throttles", yAxis = "right" }]],
        )
      }
    },
    {
      type = "log", x = 0, y = 24, width = 12, height = 6
      properties = {
        title  = "Security events by client (top 20)"
        region = local.dashboard_region
        view   = "table"
        query  = "SOURCE '${aws_cloudwatch_log_group.app.name}' | filter ispresent(securityEvent) | stats count(*) as events by securityEvent, tier, ip | sort events desc | limit 20"
      }
    },
    {
      type = "log", x = 12, y = 24, width = 12, height = 6
      properties = {
        title  = "Recent errors"
        region = local.dashboard_region
        view   = "table"
        query  = "SOURCE '${aws_cloudwatch_log_group.app.name}' | fields @timestamp, event, route, errorName, errorCode, message | filter level = 'error' | sort @timestamp desc | limit 50"
      }
    },
    {
      # Not alarmed: Next.js and uncaught errors, including bot-probe
      # noise. Look here when target 5xx rises with no matching logError line.
      type = "log", x = 0, y = 30, width = 24, height = 6
      properties = {
        title  = "Unstructured error lines (not alarmed)"
        region = local.dashboard_region
        view   = "table"
        query  = "SOURCE '${aws_cloudwatch_log_group.app.name}' | fields @timestamp, @message | filter @message like /(?i)error/ and not ispresent(securityEvent) and not ispresent(level) | sort @timestamp desc | limit 50"
      }
    },
    {
      # One series per rule's visibility_config metric_name (waf.tf),
      # which is the value WAF publishes in the Rule dimension, plus the
      # web-ACL total (Rule = ALL).
      type = "metric", x = 0, y = 36, width = 12, height = 6
      properties = {
        title  = "WAF blocked requests by rule"
        region = local.dashboard_region
        stat   = "Sum"
        period = 300
        view   = "timeSeries"
        metrics = [
          ["AWS/WAFV2", "BlockedRequests", "WebACL", "${var.app_name}-web-acl", "Rule", "ALL", "Region", var.aws_region, { label = "All rules" }],
          ["AWS/WAFV2", "BlockedRequests", "WebACL", "${var.app_name}-web-acl", "Rule", "${var.app_name}-aws-common", "Region", var.aws_region, { label = "Common rule set" }],
          ["AWS/WAFV2", "BlockedRequests", "WebACL", "${var.app_name}-web-acl", "Rule", "${var.app_name}-known-bad-inputs", "Region", var.aws_region, { label = "Known bad inputs" }],
          ["AWS/WAFV2", "BlockedRequests", "WebACL", "${var.app_name}-web-acl", "Rule", "${var.app_name}-ip-reputation", "Region", var.aws_region, { label = "IP reputation" }],
          ["AWS/WAFV2", "BlockedRequests", "WebACL", "${var.app_name}-web-acl", "Rule", "${var.app_name}-rate-auth", "Region", var.aws_region, { label = "Auth rate limit" }],
          ["AWS/WAFV2", "BlockedRequests", "WebACL", "${var.app_name}-web-acl", "Rule", "${var.app_name}-rate-all", "Region", var.aws_region, { label = "Per-IP rate limit" }],
        ]
      }
    },
    {
      # The WAF log group keeps BLOCK actions only (waf.tf), so this
      # is exactly what the WAF refused — the URIs and client IPs behind the
      # alarms above and the waf-blocked-spike trend.
      type = "log", x = 12, y = 36, width = 12, height = 6
      properties = {
        title  = "Top WAF-blocked URIs and clients"
        region = local.dashboard_region
        view   = "table"
        query  = "SOURCE '${aws_cloudwatch_log_group.waf.name}' | stats count(*) as blocks by httpRequest.uri, httpRequest.clientIp | sort blocks desc | limit 20"
      }
    },
  ]
}

resource "aws_cloudwatch_dashboard" "operations" {
  dashboard_name = "${var.app_name}-operations"
  dashboard_body = jsonencode({ widgets = local.dashboard_widgets })
}
