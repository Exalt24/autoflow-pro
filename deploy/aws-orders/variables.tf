variable "region" {
  description = "AWS region for everything in this stack."
  type        = string
  default     = "ap-southeast-2"
}

variable "name" {
  description = "Every resource name starts with this."
  type        = string
  default     = "autoflow-orders"
}

variable "model_id" {
  description = "Bedrock model or inference profile the dead-letter triage asks. Nova Micro is the small text model."
  type        = string
  default     = "apac.amazon.nova-micro-v1:0"
}

variable "foundation_model_id" {
  description = "The foundation model behind model_id, for the IAM resource."
  type        = string
  default     = "amazon.nova-micro-v1:0"
}

variable "visibility_timeout" {
  description = "Seconds a received order stays hidden. At least six times the queue function's timeout in normal use; the proof lowers it so a poison message reaches the dead-letter queue in minutes."
  type        = number
  default     = 180
}

variable "offline_plan" {
  description = "Plan with no AWS call at all (dummy credentials). For local checks only; never apply with it set."
  type        = bool
  default     = false
}
