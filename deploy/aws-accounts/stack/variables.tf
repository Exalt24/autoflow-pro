variable "env" {
  description = "dev, prod or shared. Names the resources and the state file."
  type        = string
}

variable "region" {
  type    = string
  default = "ap-southeast-2"
}

variable "deployer_role_arn" {
  description = "Role in the target account that this run assumes. Empty uses the credentials as they are."
  type        = string
  default     = ""
}

variable "emulator_endpoint" {
  description = "A local AWS emulator such as http://localhost:5000. Empty means real AWS."
  type        = string
  default     = ""
}

variable "security_account_id" {
  type = string
}

variable "log_retention_days" {
  type    = number
  default = 90
}

variable "force_destroy" {
  type    = bool
  default = false
}

variable "enable_ecs" {
  type    = bool
  default = false
}

variable "enable_alarm" {
  description = "CPU alarm on the ECS service (off in the emulator drills, see the ecs-service module)"
  type        = bool
  default     = true
}

variable "ecs_image" {
  type    = string
  default = "public.ecr.aws/docker/library/nginx:1.27-alpine"
}

variable "ecs_ingress_cidr" {
  type    = string
  default = "10.0.0.0/32"
}

variable "ecs_desired_count" {
  type    = number
  default = 1
}

variable "ecs_environment" {
  type    = map(string)
  default = {}
}

variable "enable_identity_center" {
  type    = bool
  default = false
}

variable "identity_center_instance_arn" {
  type    = string
  default = ""
}

variable "permission_sets" {
  type = map(object({
    description         = string
    session_duration    = string
    managed_policy_arns = list(string)
  }))
  default = {}
}

variable "assignments" {
  type = list(object({
    group_id       = string
    permission_set = string
    account_id     = string
  }))
  default = []
}
