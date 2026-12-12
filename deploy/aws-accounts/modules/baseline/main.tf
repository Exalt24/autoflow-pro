# What every account gets: an audit log bucket, a read-only audit role the security account can assume
# (MFA required), a password policy and a log group. Small on purpose: the point is that the same module
# is applied to each account with its own state.

terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

variable "account_name" {
  description = "dev, prod and so on. Goes into every resource name."
  type        = string
}

variable "security_account_id" {
  description = "Account whose principals may assume the audit role."
  type        = string
}

variable "log_retention_days" {
  type    = number
  default = 90
}

variable "force_destroy" {
  description = "Lets destroy empty the bucket. For emulator and proof runs only."
  type        = bool
  default     = false
}

data "aws_caller_identity" "current" {}

locals {
  bucket_name = "${var.account_name}-audit-${data.aws_caller_identity.current.account_id}"
}

resource "aws_s3_bucket" "audit" {
  bucket        = local.bucket_name
  force_destroy = var.force_destroy
}

resource "aws_s3_bucket_public_access_block" "audit" {
  bucket                  = aws_s3_bucket.audit.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "audit" {
  bucket = aws_s3_bucket.audit.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "audit" {
  bucket = aws_s3_bucket.audit.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "audit" {
  bucket = aws_s3_bucket.audit.id
  rule {
    id     = "expire-old-logs"
    status = "Enabled"
    filter {
      prefix = "logs/"
    }
    expiration {
      days = var.log_retention_days
    }
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
  }
}

data "aws_iam_policy_document" "audit_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${var.security_account_id}:root"]
    }
    condition {
      test     = "Bool"
      variable = "aws:MultiFactorAuthPresent"
      values   = ["true"]
    }
  }
}

resource "aws_iam_role" "audit" {
  name                 = "${var.account_name}-security-audit"
  assume_role_policy   = data.aws_iam_policy_document.audit_trust.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy_attachment" "audit" {
  role       = aws_iam_role.audit.name
  policy_arn = "arn:aws:iam::aws:policy/SecurityAudit"
}

resource "aws_iam_account_password_policy" "this" {
  minimum_password_length        = 14
  require_lowercase_characters   = true
  require_uppercase_characters   = true
  require_numbers                = true
  require_symbols                = true
  max_password_age               = 90
  password_reuse_prevention      = 12
  allow_users_to_change_password = true
}

resource "aws_cloudwatch_log_group" "ops" {
  name              = "/${var.account_name}/ops"
  retention_in_days = var.log_retention_days
}

output "audit_bucket" {
  value = aws_s3_bucket.audit.bucket
}

output "audit_role_arn" {
  value = aws_iam_role.audit.arn
}
