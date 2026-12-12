# Putting Terraform around infrastructure that already exists, without touching it.
# The bucket below was created by hand (ops_probe.py make-unmanaged stands in for "somebody clicked it
# together years ago"). The import blocks adopt it, so the first plan says "import" and nothing else.

terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

variable "emulator_endpoint" {
  type    = string
  default = ""
}

variable "account_id" {
  type    = string
  default = "111111111111"
}

variable "bucket" {
  type    = string
  default = "legacy-reports-111111111111"
}

locals {
  emulator = var.emulator_endpoint != ""
}

provider "aws" {
  region = "ap-southeast-2"

  assume_role {
    role_arn     = "arn:aws:iam::${var.account_id}:role/terraform-deployer"
    session_name = "terraform-import"
  }

  s3_use_path_style           = local.emulator ? true : null
  skip_credentials_validation = local.emulator ? true : null
  skip_requesting_account_id  = local.emulator ? true : null
  skip_metadata_api_check     = local.emulator ? true : null

  dynamic "endpoints" {
    for_each = local.emulator ? [var.emulator_endpoint] : []
    content {
      s3  = endpoints.value
      sts = endpoints.value
      iam = endpoints.value
    }
  }
}

import {
  to = aws_s3_bucket.legacy
  id = var.bucket
}

import {
  to = aws_s3_bucket_versioning.legacy
  id = var.bucket
}

resource "aws_s3_bucket" "legacy" {
  bucket = var.bucket
  tags = {
    owner = "reporting"
  }
}

resource "aws_s3_bucket_versioning" "legacy" {
  bucket = aws_s3_bucket.legacy.id
  versioning_configuration {
    status = "Enabled"
  }
}

# What the import found that the old setup lacked. Added on the second change, after the import is clean,
# so the import itself stays a no-op on the real bucket.
resource "aws_s3_bucket_public_access_block" "legacy" {
  count                   = var.harden ? 1 : 0
  bucket                  = aws_s3_bucket.legacy.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

variable "harden" {
  type    = bool
  default = false
}
