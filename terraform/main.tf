terraform {
  required_version = ">= 1.6"

  backend "s3" {
    bucket         = "wheel-app-tfstate-persist"
    key            = "wheel-app/terraform.tfstate"
    region         = "us-west-2"
    dynamodb_table = "wheel-app-tfstate-lock"
    encrypt        = true
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

# Route 53 publishes HealthCheckStatus metrics only in us-east-1, and a
# CloudWatch alarm can notify only an SNS topic in its own region, so the
# external uptime check's alarm and topic are created there. The
# health check itself is region-agnostic and uses the default provider.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
}

data "aws_caller_identity" "current" {}
data "aws_availability_zones" "available" { state = "available" }
