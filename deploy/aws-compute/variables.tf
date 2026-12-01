variable "region" {
  description = "AWS region for everything in this stack."
  type        = string
  default     = "ap-southeast-2"
}

variable "name" {
  description = "Every resource name starts with this."
  type        = string
  default     = "autoflow-proof"
}

variable "allowed_cidr" {
  description = "The one CIDR block that may reach the instance on its port. Use your own public address as a /32. There is no default on purpose."
  type        = string

  validation {
    condition     = can(cidrhost(var.allowed_cidr, 0)) && !contains(["0.0.0.0/0", "::/0"], var.allowed_cidr)
    error_message = "allowed_cidr must be a CIDR block and must not be open to the whole internet."
  }
}

variable "instance_type" {
  description = "EC2 instance type. t3.micro is the small burstable type; the plan of the account decides which types it may launch."
  type        = string
  default     = "t3.micro"
}

variable "instance_port" {
  description = "Port the page and the health route are served on. The security group opens only this one, only to allowed_cidr."
  type        = number
  default     = 8080
}

variable "ami_id" {
  description = "AMI for the instance. Null looks up the latest Amazon Linux 2023 image through the public SSM parameter."
  type        = string
  default     = null
}

variable "route_modes" {
  description = "Mode of each route of the Lambda function: legacy or modern (the strangler router in serverless/orders). Moving a route is a change of this value."
  type        = map(string)
  default = {
    "GET /orders/{order_id}"              = "modern"
    "GET /customers/{customer_id}/orders" = "legacy"
  }
}

variable "log_retention_days" {
  description = "Days the Lambda log group keeps its lines."
  type        = number
  default     = 1
}

variable "offline_plan" {
  description = "Plan with no AWS call at all (dummy credentials). For CI and local checks only; never apply with it set."
  type        = bool
  default     = false
}
