# The one thing the account stack cannot create for itself: the bucket that holds every account's state.
# Applied once, by hand, with local state, then left alone. Each account's stack keeps its own state object
# in this bucket (see ../envs/backend-<env>.hcl).
#
# Versioning is the point. A bad state edit or a lost state file is undone by restoring an earlier object
# version (the drill in ../drills/state-rollback.sh does exactly that).

terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

variable "region" {
  type    = string
  default = "ap-southeast-2"
}

variable "state_bucket" {
  type    = string
  default = "tfstate-shared"
}

variable "emulator_endpoint" {
  description = "A local AWS emulator such as http://localhost:5000. Empty means real AWS."
  type        = string
  default     = ""
}

variable "force_destroy" {
  description = "Lets destroy empty the bucket. For emulator runs only."
  type        = bool
  default     = false
}

locals {
  emulator = var.emulator_endpoint != ""
}

provider "aws" {
  region = var.region

  s3_use_path_style           = local.emulator ? true : null
  skip_credentials_validation = local.emulator ? true : null
  skip_requesting_account_id  = local.emulator ? true : null
  skip_metadata_api_check     = local.emulator ? true : null

  dynamic "endpoints" {
    for_each = local.emulator ? [var.emulator_endpoint] : []
    content {
      s3  = endpoints.value
      sts = endpoints.value
    }
  }
}

resource "aws_s3_bucket" "state" {
  bucket        = var.state_bucket
  force_destroy = var.force_destroy
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket                  = aws_s3_bucket.state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = true
  }
}

# Old state versions are the rollback history, so they are kept for a long time and then expire.
resource "aws_s3_bucket_lifecycle_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    id     = "expire-old-state-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 365
    }
  }
}

output "state_bucket" {
  value = aws_s3_bucket.state.bucket
}
