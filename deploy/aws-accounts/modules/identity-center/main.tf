# IAM Identity Center: permission sets and the group-to-account assignments that give people access.
# Applied once, in the account that holds the Identity Center instance. People sign in through SSO and
# get a short session in each account; nobody holds a long-lived IAM user key.

terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

variable "instance_arn" {
  description = "ARN of the Identity Center instance (arn:aws:sso:::instance/ssoins-...)."
  type        = string
}

variable "permission_sets" {
  description = "Name to settings. managed_policy_arns are attached to the set."
  type = map(object({
    description         = string
    session_duration    = string
    managed_policy_arns = list(string)
  }))
}

variable "assignments" {
  description = "One entry per (group, permission set, account) the group may sign in to."
  type = list(object({
    group_id       = string
    permission_set = string
    account_id     = string
  }))
}

locals {
  assignments = { for a in var.assignments : "${a.group_id}/${a.permission_set}/${a.account_id}" => a }
  managed = merge([
    for name, ps in var.permission_sets : {
      for arn in ps.managed_policy_arns : "${name}/${arn}" => { name = name, arn = arn }
    }
  ]...)
}

resource "aws_ssoadmin_permission_set" "this" {
  for_each         = var.permission_sets
  name             = each.key
  description      = each.value.description
  instance_arn     = var.instance_arn
  session_duration = each.value.session_duration
}

resource "aws_ssoadmin_managed_policy_attachment" "this" {
  for_each           = local.managed
  instance_arn       = var.instance_arn
  managed_policy_arn = each.value.arn
  permission_set_arn = aws_ssoadmin_permission_set.this[each.value.name].arn
}

resource "aws_ssoadmin_account_assignment" "this" {
  for_each           = local.assignments
  instance_arn       = var.instance_arn
  permission_set_arn = aws_ssoadmin_permission_set.this[each.value.permission_set].arn
  principal_id       = each.value.group_id
  principal_type     = "GROUP"
  target_id          = each.value.account_id
  target_type        = "AWS_ACCOUNT"
}

output "permission_set_arns" {
  value = { for k, v in aws_ssoadmin_permission_set.this : k => v.arn }
}
