const fs = require('fs')
const path = require('path')
const { readTfFile, getResourceBlock, getResourceBlocks, stripLineComments } = require('./helpers/tfHelper')

const ROOT = path.resolve(__dirname, '../..')

/** The `{ Sid = "<sid>" ... }` statement of a jsonencode'd policy, up to its closing brace at the same depth. Mirrors the helper in terraform-security.test.js. */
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

describe('Monitoring & Alerting (monitoring.tf)', () => {
  let content
  let alarms

  beforeAll(() => {
    content = readTfFile('monitoring.tf')
    alarms = getResourceBlocks(content, 'aws_cloudwatch_metric_alarm')
  })

  describe('notifications', () => {
    it('creates an SNS topic for alerts', () => {
      expect(getResourceBlock(content, 'aws_sns_topic', 'alerts')).not.toBeNull()
    })

    it('subscribes var.alarm_email only when it is set', () => {
      const sub = getResourceBlock(content, 'aws_sns_topic_subscription', 'alerts_email')
      expect(sub).toMatch(/count\s*=\s*var\.alarm_email == "" \? 0 : 1/)
      expect(sub).toMatch(/protocol\s*=\s*"email"/)
      expect(sub).toMatch(/endpoint\s*=\s*var\.alarm_email/)
    })

    it('limits topic publishing to CloudWatch and EventBridge in this account', () => {
      const policy = getResourceBlock(content, 'aws_sns_topic_policy', 'alerts')
      expect(policy).toContain('cloudwatch.amazonaws.com')
      expect(policy).toContain('events.amazonaws.com')
      expect(policy).toContain('aws:SourceAccount')
    })

    it('passes the alarm email from a GitHub secret in the Terraform workflow', () => {
      const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/terraform.yml'), 'utf8')
      expect(wf.match(/TF_VAR_alarm_email: \$\{\{ secrets\.ALARM_EMAIL \}\}/g)).toHaveLength(2)
    })
  })

  describe('alarms', () => {
    it('covers availability, latency/scaling, security, email and database signals', () => {
      const names = alarms.map((a) => a.name).sort()
      expect(names).toEqual([
        'admin_role_changes',
        'app_errors',
        'audit_write_failures',
        'certificate_expiry',
        'client_4xx_spike',
        'csrf_blocked',
        'dynamodb_throttles',
        'ecs_cpu_high',
        'ecs_memory_high',
        'elb_5xx',
        'external_uptime',
        'latency_p95',
        'login_failures',
        'login_throttled',
        'no_healthy_targets',
        'rate_limited_clients',
        'request_spike',
        'ses_bounce_rate',
        'ses_complaint_rate',
        'ses_send_spike',
        'spot_interruptions',
        'target_5xx_rate',
        'unhealthy_targets',
        'waf_auth_rate_blocked',
        'waf_blocked_spike',
      ])
    })

    // Route 53 publishes HealthCheckStatus only in us-east-1, and a
    // CloudWatch alarm can notify only an SNS topic in its own region, so the
    // external-uptime alarm (and its topic) live in us-east-1 and notify
    // local.us_east_1_alarm_actions. Its alarm name is the shared local
    // local.external_uptime_alarm_name, which the us-east-1 topic policy pins
    // in its confused-deputy condition. Every other alarm notifies the
    // app-region topic through local.alarm_actions and names itself inline.
    // This is an exception for that one alarm, not a weakening of the rule.
    const usEast1Alarms = new Map([['external_uptime', 'local.us_east_1_alarm_actions']])

    it('notifies the topic on alarm and on recovery, with a description and explicit missing-data handling', () => {
      for (const { name, content: block } of alarms) {
        const expected = (usEast1Alarms.get(name) ?? 'local.alarm_actions').replace(/\./g, '\\.')
        expect({ name, ok: new RegExp(`alarm_actions\\s*=\\s*${expected}`).test(block) }).toEqual({ name, ok: true })
        expect({ name, ok: new RegExp(`ok_actions\\s*=\\s*${expected}`).test(block) }).toEqual({ name, ok: true })
        expect({ name, ok: /alarm_description\s*=/.test(block) }).toEqual({ name, ok: true })
        expect({ name, ok: /treat_missing_data\s*=/.test(block) }).toEqual({ name, ok: true })
        const nameOk =
          name === 'external_uptime'
            ? /alarm_name\s*=\s*local\.external_uptime_alarm_name/.test(block)
            : /alarm_name\s*=\s*"\$\{var\.app_name\}-/.test(block)
        expect({ name, ok: nameOk }).toEqual({ name, ok: true })
      }
      expect(content).toMatch(/alarm_actions\s*=\s*\[aws_sns_topic\.alerts\.arn\]/)
      // The shared local keeps the app-name convention the inline names use.
      expect(content).toMatch(/external_uptime_alarm_name\s*=\s*"\$\{var\.app_name\}-external-uptime"/)
    })

    it('treats missing health data as down, so a vanished target still alarms', () => {
      const block = getResourceBlock(content, 'aws_cloudwatch_metric_alarm', 'no_healthy_targets')
      expect(block).toMatch(/treat_missing_data\s*=\s*"breaching"/)
    })

    it('shows every alarm on the dashboard', () => {
      for (const { name } of alarms) {
        expect(content).toContain(`aws_cloudwatch_metric_alarm.${name}.arn`)
      }
    })

    it('avoids anomaly detection alarms (3x the cost of static thresholds)', () => {
      expect(content).not.toMatch(/ANOMALY_DETECTION_BAND/)
    })
  })

  // Security requirements: assertions run against
  // stripLineComments'd content so commented-out HCL cannot satisfy them.
  describe('external uptime check', () => {
    let live

    beforeAll(() => {
      live = stripLineComments(content)
    })

    it('aliases a us-east-1 provider and pins every us-east-1 resource to it', () => {
      const main = readTfFile('main.tf')
      expect(main).toMatch(/provider\s+"aws"\s+\{[^}]*alias\s*=\s*"us_east_1"[^}]*region\s*=\s*"us-east-1"/)

      const usEast1Resources = [
        ['aws_sns_topic', 'alerts_use1'],
        ['aws_sns_topic_policy', 'alerts_use1'],
        ['aws_sns_topic_subscription', 'alerts_email_use1'],
        ['aws_cloudwatch_metric_alarm', 'external_uptime'],
      ]
      for (const [type, name] of usEast1Resources) {
        const block = getResourceBlock(live, type, name)
        expect({ type, name, ok: block !== null && /provider\s*=\s*aws\.us_east_1/.test(block) }).toEqual({
          type,
          name,
          ok: true,
        })
      }
    })

    it('checks the public hostname over HTTPS on 443 at /api/health, with no string matching', () => {
      const hc = getResourceBlock(live, 'aws_route53_health_check', 'app')
      expect(hc).toMatch(/fqdn\s*=\s*var\.domain/)
      expect(hc).toMatch(/type\s*=\s*"HTTPS"/)
      expect(hc).toMatch(/port\s*=\s*443/)
      expect(hc).toMatch(/resource_path\s*=\s*"\/api\/health"/)
      expect(hc).toMatch(/enable_sni\s*=\s*true/)
      expect(hc).toMatch(/request_interval\s*=\s*30/)
      expect(hc).toMatch(/failure_threshold\s*=\s*3/)
      // 2xx/3xx on /api/health is sufficient; string matching would add cost
      // and a body dependency.
      expect(hc).not.toMatch(/matches|search_string|success_codes|failure_codes/)
    })

    it('keeps the us-east-1 topic off the AWS-managed SNS key and subscribes the alarm email', () => {
      const topic = getResourceBlock(live, 'aws_sns_topic', 'alerts_use1')
      // CloudWatch alarms cannot publish to a topic encrypted with
      // alias/aws/sns (its key policy is immutable and grants no
      // cloudwatch.amazonaws.com access), and the security requirements omit a CMK for
      // this transient, public-status topic. Setting either is forbidden.
      expect(topic).not.toMatch(/kms_master_key_id/)
      expect(topic).not.toMatch(/alias\/aws\/sns/)

      const sub = getResourceBlock(live, 'aws_sns_topic_subscription', 'alerts_email_use1')
      expect(sub).toMatch(/count\s*=\s*var\.alarm_email == "" \? 0 : 1/)
      expect(sub).toMatch(/protocol\s*=\s*"email"/)
      expect(sub).toMatch(/endpoint\s*=\s*var\.alarm_email/)
      expect(sub).toMatch(/topic_arn\s*=\s*aws_sns_topic\.alerts_use1\.arn/)
    })

    it('grants CloudWatch sns:Publish on the exact topic, with confused-deputy guards and a TLS deny', () => {
      const policy = getResourceBlock(live, 'aws_sns_topic_policy', 'alerts_use1')
      // Pin the exact statement set so a permissive third statement cannot slip in.
      expect([...policy.matchAll(/Sid\s*=\s*"([^"]+)"/g)].map((m) => m[1])).toEqual([
        'AllowAlarmPublish',
        'DenyInsecureTransport',
      ])
      expect(policy.match(/Effect\s*=/g)).toHaveLength(2)
      const allow = statementBySid(policy, 'AllowAlarmPublish')
      expect(allow).toMatch(/Effect\s*=\s*"Allow"/)
      expect(allow).toContain('cloudwatch.amazonaws.com')
      // No EventBridge rules target this topic, and no wildcard principal.
      expect(allow).not.toContain('events.amazonaws.com')
      expect(allow).not.toMatch(/Principal\s*=\s*"\*"/)
      expect(allow).toMatch(/Action\s*=\s*"sns:Publish"/)
      expect(allow).not.toMatch(/sns:\*/)
      expect(allow).toMatch(/Resource\s*=\s*aws_sns_topic\.alerts_use1\.arn/)
      expect(allow).not.toMatch(/Resource\s*=\s*"\*"/)
      // Confused-deputy guards: the source account and the exact us-east-1
      // alarm ARN (ArnEquals, never ArnLike with a wildcard).
      expect(allow).toMatch(/aws:SourceAccount/)
      expect(allow).toMatch(/data\.aws_caller_identity\.current\.account_id/)
      expect(allow).toMatch(/ArnEquals\s*=\s*\{\s*"aws:SourceArn"\s*=\s*"arn:aws:cloudwatch:us-east-1:/)
      expect(allow).toMatch(/alarm:\$\{local\.external_uptime_alarm_name\}/)
      expect(allow).not.toMatch(/ArnLike/)
      expect(allow).not.toMatch(/alarm:\*/)

      const deny = statementBySid(policy, 'DenyInsecureTransport')
      expect(deny).toMatch(/Effect\s*=\s*"Deny"/)
      expect(deny).toMatch(/Principal\s*=\s*"\*"/)
      expect(deny).toMatch(/Action\s*=\s*"sns:Publish"/)
      expect(deny).toMatch(/Resource\s*=\s*aws_sns_topic\.alerts_use1\.arn/)
      expect(deny).toMatch(/Bool\s*=\s*\{\s*"aws:SecureTransport"\s*=\s*"false"/)
    })

    it('alarms in us-east-1 on HealthCheckStatus via the us-east-1 topic, treating missing data as down', () => {
      const alarm = getResourceBlock(live, 'aws_cloudwatch_metric_alarm', 'external_uptime')
      expect(alarm).toMatch(/namespace\s*=\s*"AWS\/Route53"/)
      expect(alarm).toMatch(/metric_name\s*=\s*"HealthCheckStatus"/)
      expect(alarm).toMatch(/HealthCheckId\s*=\s*aws_route53_health_check\.app\.id/)
      expect(alarm).toMatch(/statistic\s*=\s*"Minimum"/)
      expect(alarm).toMatch(/period\s*=\s*60/)
      expect(alarm).toMatch(/comparison_operator\s*=\s*"LessThanThreshold"/)
      expect(alarm).toMatch(/threshold\s*=\s*1\b/)
      expect(alarm).toMatch(/treat_missing_data\s*=\s*"breaching"/)
      // The local resolves to the us-east-1 topic; an alarm can only notify a
      // topic in its own region, so the app-region topic must not appear.
      expect(alarm).toMatch(/alarm_actions\s*=\s*local\.us_east_1_alarm_actions/)
      expect(alarm).toMatch(/ok_actions\s*=\s*local\.us_east_1_alarm_actions/)
      expect(alarm).not.toMatch(/local\.alarm_actions/)
      expect(live).toMatch(/us_east_1_alarm_actions\s*=\s*\[aws_sns_topic\.alerts_use1\.arn\]/)
    })

    it('alarms in the app region on ACM DaysToExpiry below 30 days, on the app-region topic', () => {
      const alarm = getResourceBlock(live, 'aws_cloudwatch_metric_alarm', 'certificate_expiry')
      expect(alarm).not.toMatch(/provider\s*=\s*aws\.us_east_1/)
      expect(alarm).toMatch(/namespace\s*=\s*"AWS\/CertificateManager"/)
      expect(alarm).toMatch(/metric_name\s*=\s*"DaysToExpiry"/)
      expect(alarm).toMatch(/CertificateArn\s*=\s*aws_acm_certificate\.app\.arn/)
      expect(alarm).toMatch(/statistic\s*=\s*"Minimum"/)
      expect(alarm).toMatch(/period\s*=\s*86400/)
      expect(alarm).toMatch(/comparison_operator\s*=\s*"LessThanThreshold"/)
      expect(alarm).toMatch(/threshold\s*=\s*local\.alarm\.cert_days_to_expiry/)
      expect(live).toMatch(/cert_days_to_expiry\s*=\s*30/)
      // ACM stops publishing DaysToExpiry once a certificate expires, so
      // missing data is a problem here (fail-closed, security requirement).
      expect(alarm).toMatch(/treat_missing_data\s*=\s*"breaching"/)
      expect(alarm).toMatch(/alarm_actions\s*=\s*local\.alarm_actions/)
      expect(alarm).toMatch(/ok_actions\s*=\s*local\.alarm_actions/)
    })

    it('shows both new alarms on the operations dashboard alarm widget', () => {
      const widgetAlarms = live.match(/alarms\s*=\s*\[([^\]]*)\]/)
      expect(widgetAlarms).not.toBeNull()
      expect(widgetAlarms[1]).toContain('aws_cloudwatch_metric_alarm.external_uptime.arn')
      expect(widgetAlarms[1]).toContain('aws_cloudwatch_metric_alarm.certificate_expiry.arn')
    })
  })

  describe('client 4xx and WAF alarms', () => {
    it('keeps the client 4xx alarm below the 301-per-5min burst that motivated it', () => {
      const m = content.match(/client_4xx_per_5min\s*=\s*(\d+)/)
      expect(m).not.toBeNull()
      expect(Number(m[1])).toBeLessThan(301)
    })

    it('alarms on blocks by the WAF rate-auth rule, keyed by its metric name', () => {
      // WAF publishes BlockedRequests under each rule's visibility_config
      // metric_name in the Rule dimension, so the alarm must track waf.tf.
      const waf = readTfFile('waf.tf')
      const afterRateAuth = waf.slice(waf.indexOf('"rate-auth"'))
      const metricMatch = afterRateAuth.match(/metric_name\s*=\s*"([^"]+)"/)
      expect(metricMatch).not.toBeNull()

      const block = getResourceBlock(content, 'aws_cloudwatch_metric_alarm', 'waf_auth_rate_blocked')
      expect(block).not.toBeNull()
      expect(block).toMatch(/namespace\s*=\s*"AWS\/WAFV2"/)
      expect(block).toMatch(/metric_name\s*=\s*"BlockedRequests"/)
      expect(block).toMatch(/WebACL\s*=\s*"\$\{var\.app_name\}-web-acl"/)
      expect(block).toMatch(/Region\s*=\s*var\.aws_region/)
      const ruleDim = block.match(/Rule\s*=\s*"([^"]+)"/)
      expect(ruleDim).not.toBeNull()
      expect(ruleDim[1]).toBe(metricMatch[1])
      expect(block).toMatch(/statistic\s*=\s*"Sum"/)
      expect(block).toMatch(/period\s*=\s*300/)
      expect(block).toMatch(/comparison_operator\s*=\s*"GreaterThanOrEqualToThreshold"/)
      expect(block).toMatch(/threshold\s*=\s*local\.alarm\.waf_auth_blocked_per_5min/)
    })

    it('alarms on a spike of WAF blocks across all rules, with an interim threshold to re-tune', () => {
      const block = getResourceBlock(content, 'aws_cloudwatch_metric_alarm', 'waf_blocked_spike')
      expect(block).not.toBeNull()
      expect(block).toMatch(/namespace\s*=\s*"AWS\/WAFV2"/)
      expect(block).toMatch(/metric_name\s*=\s*"BlockedRequests"/)
      expect(block).toMatch(/WebACL\s*=\s*"\$\{var\.app_name\}-web-acl"/)
      expect(block).toMatch(/Rule\s*=\s*"ALL"/)
      expect(block).toMatch(/Region\s*=\s*var\.aws_region/)
      expect(block).toMatch(/statistic\s*=\s*"Sum"/)
      expect(block).toMatch(/period\s*=\s*300/)
      expect(block).toMatch(/comparison_operator\s*=\s*"GreaterThanOrEqualToThreshold"/)
      expect(block).toMatch(/threshold\s*=\s*local\.alarm\.waf_blocked_spike_per_5min/)
      // The threshold is interim until a 7-day baseline is measured (phase 2).
      expect(content).toMatch(/re-tune from a 7-day WAF baseline/)
    })

    it('shows both WAF alarms on the dashboard alarm widget', () => {
      const widget = content.match(/alarms\s*=\s*\[([\s\S]*?)\]/)
      expect(widget).not.toBeNull()
      expect(widget[1]).toContain('aws_cloudwatch_metric_alarm.waf_auth_rate_blocked.arn')
      expect(widget[1]).toContain('aws_cloudwatch_metric_alarm.waf_blocked_spike.arn')
    })

    it('puts WAF blocked-request widgets on the dashboard', () => {
      expect(content).toContain('WAF blocked requests by rule')
      expect(content).toMatch(/SOURCE '\$\{aws_cloudwatch_log_group\.waf\.name\}'/)
      expect(content).toMatch(/stats count\(\*\) as blocks by httpRequest\.uri, httpRequest\.clientIp/)
    })
  })

  describe('security event metrics', () => {
    const appEventNames = () => {
      // Every server file that can log a security event.
      const walk = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
        const rel = path.join(dir, e.name)
        if (e.isDirectory()) return walk(rel)
        return /\.(m?js)$/.test(e.name) ? [rel] : []
      })
      const files = ['proxy.js', ...walk('app'), ...walk('lib')]
      const names = new Set()
      for (const f of files) {
        const src = fs.readFileSync(path.join(ROOT, f), 'utf8')
        for (const m of src.matchAll(/logSecurityEvent\(\s*['"]([a-z_]+)['"]/g)) names.add(m[1])
      }
      return [...names].sort()
    }

    it('has a metric filter for every security event the app logs', () => {
      const names = appEventNames()
      expect(names).toEqual([
        'admin_role_changed', 'audit_write_failed', 'csrf_blocked', 'login_failed', 'login_throttled',
        'metrics_write_failed', 'mfa_changed', 'org_deleted', 'org_member_removed', 'org_ownership_transferred',
        'password_changed', 'rate_limited', 'sessions_revoked',
      ])
      const filters = getResourceBlocks(content, 'aws_cloudwatch_log_metric_filter').map((f) => f.content).join('\n')
      for (const name of names) expect(filters).toContain(`$.securityEvent = \\"${name}\\"`)
    })

    it('counts usage-metrics write failures without alarming on them', () => {
      const filter = getResourceBlock(content, 'aws_cloudwatch_log_metric_filter', 'metrics_write_failed')
      expect(filter).toContain('$.securityEvent = \\"metrics_write_failed\\"')
      // Ties the no-alarm check below to the metric this filter really emits.
      expect(filter).toMatch(/metric_transformation\s*\{[^}]*name\s*=\s*"MetricsWriteFailures"/)
      expect(content).not.toMatch(/metric_name\s*=\s*"MetricsWriteFailures"/)
    })

    it('counts structured logError lines for AppErrors, not every line containing "error"', () => {
      const filter = getResourceBlock(content, 'aws_cloudwatch_log_metric_filter', 'app_errors')
      expect(filter).toMatch(/pattern\s*=\s*"\{ \$\.level = \\"error\\" \}"/)
      expect(filter).toMatch(/metric_transformation\s*\{[^}]*name\s*=\s*"AppErrors"/)
      expect(filter).not.toMatch(/\?error|\?Error|\?ERROR/)
      // The alarm still reads this metric.
      const alarm = getResourceBlock(content, 'aws_cloudwatch_metric_alarm', 'app_errors')
      expect(alarm).toContain('aws_cloudwatch_log_metric_filter.app_errors.metric_transformation[0].name')
    })

    it('keeps unstructured error lines visible on the dashboard without alarming on them', () => {
      expect(content).toContain("filter level = 'error'")
      expect(content).toContain('Unstructured error lines (not alarmed)')
      expect(content).toMatch(/not ispresent\(securityEvent\) and not ispresent\(level\)/)
    })

    it('reads the app log group (or, for ECS events, the stopped-task log) and adds no dimensions (one custom metric per filter)', () => {
      const groupFor = (name) => (name === 'spot_interruptions' ? 'ecs_events' : 'app')
      for (const { name, content: block } of getResourceBlocks(content, 'aws_cloudwatch_log_metric_filter')) {
        const group = new RegExp(`log_group_name\\s*=\\s*aws_cloudwatch_log_group\\.${groupFor(name)}\\.name`)
        expect({ name, ok: group.test(block) }).toEqual({ name, ok: true })
        expect({ name, dims: /dimensions/.test(block) }).toEqual({ name, dims: false })
      }
    })
  })

  describe('ECS events and deployments', () => {
    it('emails on crashes and failed starts, but not on deployments or Spot interruptions', () => {
      const rule = getResourceBlock(content, 'aws_cloudwatch_event_rule', 'ecs_task_stopped')
      expect(rule).toMatch(/stopCode\s*=\s*\["EssentialContainerExited", "TaskFailedToStart"\]/)
      expect(rule).not.toContain('SpotInterruption')
      expect(rule).not.toContain('ServiceSchedulerInitiated')
    })

    it('counts Spot interruptions from the stopped-task log and alarms only when they are frequent', () => {
      const filter = getResourceBlock(content, 'aws_cloudwatch_log_metric_filter', 'spot_interruptions')
      expect(filter).toMatch(/log_group_name\s*=\s*aws_cloudwatch_log_group\.ecs_events\.name/)
      expect(filter).toContain('$.detail.stopCode = \\"SpotInterruption\\"')

      const alarm = getResourceBlock(content, 'aws_cloudwatch_metric_alarm', 'spot_interruptions')
      expect(alarm).toMatch(/period\s*=\s*86400/)
      expect(alarm).toMatch(/comparison_operator\s*=\s*"GreaterThanThreshold"/)
      expect(alarm).toMatch(/threshold\s*=\s*local\.alarm\.spot_interruptions_per_day/)
      expect(alarm).toMatch(/treat_missing_data\s*=\s*"notBreaching"/)
    })

    it('logs every stopped task, with its reason, to a dedicated log group', () => {
      const rule = getResourceBlock(content, 'aws_cloudwatch_event_rule', 'ecs_task_stopped_log')
      expect(rule).toMatch(/lastStatus\s*=\s*\["STOPPED"\]/)
      expect(rule).not.toContain('stopCode')

      const target = getResourceBlock(content, 'aws_cloudwatch_event_target', 'ecs_task_stopped_log')
      expect(target).toMatch(/arn\s*=\s*aws_cloudwatch_log_group\.ecs_events\.arn/)
      expect(target).not.toContain('aws_sns_topic')

      const group = getResourceBlock(content, 'aws_cloudwatch_log_group', 'ecs_events')
      expect(group).toMatch(/name\s*=\s*"\/aws\/events\//)
      expect(group).toMatch(/retention_in_days\s*=\s*365/)

      const policy = getResourceBlock(content, 'aws_cloudwatch_log_resource_policy', 'ecs_events')
      expect(policy).toContain('events.amazonaws.com')
      expect(policy).toContain('aws_cloudwatch_log_group.ecs_events.arn')
    })

    it('rolls back failed deployments so the deployment-failed notification can fire', () => {
      const service = getResourceBlock(readTfFile('ecs.tf'), 'aws_ecs_service', 'app')
      expect(service).toMatch(/deployment_circuit_breaker\s*\{[^}]*enable\s*=\s*true[^}]*rollback\s*=\s*true/)
      expect(getResourceBlock(content, 'aws_cloudwatch_event_rule', 'ecs_deployment_failed')).toContain('SERVICE_DEPLOYMENT_FAILED')
    })
  })

  it('creates a single operations dashboard', () => {
    const dashboards = getResourceBlocks(content, 'aws_cloudwatch_dashboard')
    expect(dashboards.map((d) => d.name)).toEqual(['operations'])
  })
})
