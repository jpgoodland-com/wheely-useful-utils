output "ecr_repository_url" {
  description = "ECR repository URL — use this to tag and push images"
  value       = aws_ecr_repository.app.repository_url
}

output "app_url" {
  description = "Public URL of the application"
  value       = "https://${var.domain}"
}

output "alb_dns_name" {
  description = "ALB DNS name — the Route 53 alias record points here"
  value       = aws_lb.app.dns_name
}

output "ecs_cluster_name" {
  value = aws_ecs_cluster.main.name
}

output "ecs_service_name" {
  value = aws_ecs_service.app.name
}

output "cloudwatch_log_group" {
  value = aws_cloudwatch_log_group.app.name
}

output "alerts_topic_arn" {
  description = "SNS topic that receives CloudWatch alarm and ECS event notifications"
  value       = aws_sns_topic.alerts.arn
}

output "dashboard_url" {
  description = "CloudWatch operations dashboard"
  value       = "https://${var.aws_region}.console.aws.amazon.com/cloudwatch/home?region=${var.aws_region}#dashboards/dashboard/${aws_cloudwatch_dashboard.operations.dashboard_name}"
}

output "github_deploy_role_arn" {
  description = "IAM role ARN for .github/workflows/deploy.yml (set as AWS_DEPLOY_ROLE_ARN repository variable)"
  value       = aws_iam_role.github_deploy.arn
}
