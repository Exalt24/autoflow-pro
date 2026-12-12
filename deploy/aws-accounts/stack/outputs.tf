output "audit_bucket" {
  value = module.baseline.audit_bucket
}

output "kms_key_arn" {
  value = module.baseline.kms_key_arn
}

output "audit_role_arn" {
  value = module.baseline.audit_role_arn
}

output "service_name" {
  value = one(module.service[*].service_name)
}

output "cluster_name" {
  value = one(module.service[*].cluster_name)
}

output "permission_set_arns" {
  value = one(module.identity_center[*].permission_set_arns)
}
