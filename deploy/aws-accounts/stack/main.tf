terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }

  # Partial configuration: the bucket, key and region come from envs/backend-<env>.hcl, so one codebase
  # keeps a separate state file per account. terraform init -backend-config=../envs/backend-dev.hcl
  backend "s3" {}
}

locals {
  emulator = var.emulator_endpoint != ""
}

provider "aws" {
  region = var.region

  # Which account this run changes is decided by the role it assumes, not by the keys on the machine.
  # Empty deployer_role_arn means "use the credentials as they are" (a single account, or CI that is
  # already signed in to the target account).
  dynamic "assume_role" {
    for_each = var.deployer_role_arn == "" ? [] : [var.deployer_role_arn]
    content {
      role_arn     = assume_role.value
      session_name = "terraform-${var.env}"
    }
  }

  s3_use_path_style           = local.emulator ? true : null
  skip_credentials_validation = local.emulator ? true : null
  skip_requesting_account_id  = local.emulator ? true : null
  skip_metadata_api_check     = local.emulator ? true : null

  dynamic "endpoints" {
    for_each = local.emulator ? [var.emulator_endpoint] : []
    content {
      s3         = endpoints.value
      iam        = endpoints.value
      kms        = endpoints.value
      sts        = endpoints.value
      ec2        = endpoints.value
      ecs        = endpoints.value
      logs       = endpoints.value
      cloudwatch = endpoints.value
      ssoadmin   = endpoints.value
      dynamodb   = endpoints.value
    }
  }
}

module "baseline" {
  source              = "../modules/baseline"
  account_name        = var.env
  security_account_id = var.security_account_id
  log_retention_days  = var.log_retention_days
  force_destroy       = var.force_destroy
}

data "aws_vpc" "default" {
  count   = var.enable_ecs ? 1 : 0
  default = true
}

data "aws_subnets" "default" {
  count = var.enable_ecs ? 1 : 0
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default[0].id]
  }
}

module "service" {
  count = var.enable_ecs ? 1 : 0

  source           = "../modules/ecs-service"
  name             = "${var.env}-web"
  image            = var.ecs_image
  vpc_id           = data.aws_vpc.default[0].id
  subnet_ids       = data.aws_subnets.default[0].ids
  ingress_cidr     = var.ecs_ingress_cidr
  desired_count    = var.ecs_desired_count
  assign_public_ip = true
  environment      = var.ecs_environment
  log_kms_key_arn  = module.baseline.kms_key_arn
  create_alarm     = var.enable_alarm
}

module "identity_center" {
  count = var.enable_identity_center ? 1 : 0

  source          = "../modules/identity-center"
  instance_arn    = var.identity_center_instance_arn
  permission_sets = var.permission_sets
  assignments     = var.assignments
}
