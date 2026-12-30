terraform {
  required_version = ">= 1.5"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }
}

provider "aws" {
  region = var.region

  # offline_plan is for local checks: plan with dummy credentials and no network. Never apply with it set.
  skip_credentials_validation = var.offline_plan ? true : null
  skip_requesting_account_id  = var.offline_plan ? true : null
  skip_metadata_api_check     = var.offline_plan ? true : null

  default_tags {
    tags = {
      Project   = "autoflow-pro"
      Stack     = "aws-orders"
      ManagedBy = "terraform"
    }
  }
}

data "aws_caller_identity" "current" {
  count = var.offline_plan ? 0 : 1
}

locals {
  account = var.offline_plan ? "000000000000" : data.aws_caller_identity.current[0].account_id

  # the eight tasks of serverless/orders/saga/order_saga.asl.json; each is its own function
  tasks = toset([
    "reserve-inventory", "charge-payment", "create-shipment", "confirm-order",
    "cancel-shipment", "refund-payment", "release-inventory", "cancel-order",
  ])

  functions = concat(["queue", "stream", "triage"], tolist(local.tasks))

  # the definition names a placeholder account; the deployed one names these functions
  definition = replace(
    file("${path.module}/../../serverless/orders/saga/order_saga.asl.json"),
    "arn:aws:lambda:ap-southeast-2:123456789012:function:orders-",
    "arn:aws:lambda:${var.region}:${local.account}:function:${var.name}-",
  )
}

# ---- tables --------------------------------------------------------------------------------------------------------

resource "aws_dynamodb_table" "orders" {
  name             = "${var.name}-orders"
  billing_mode     = "PAY_PER_REQUEST"
  hash_key         = "PK"
  range_key        = "SK"
  stream_enabled   = true
  stream_view_type = "NEW_AND_OLD_IMAGES"

  attribute {
    name = "PK"
    type = "S"
  }
  attribute {
    name = "SK"
    type = "S"
  }
  attribute {
    name = "GSI1PK"
    type = "S"
  }
  attribute {
    name = "GSI1SK"
    type = "S"
  }

  global_secondary_index {
    name            = "GSI1"
    projection_type = "ALL"

    key_schema {
      attribute_name = "GSI1PK"
      key_type       = "HASH"
    }
    key_schema {
      attribute_name = "GSI1SK"
      key_type       = "RANGE"
    }
  }
}

resource "aws_dynamodb_table" "views" {
  name         = "${var.name}-order-views"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "customer_id"
  range_key    = "order_id"

  attribute {
    name = "customer_id"
    type = "S"
  }
  attribute {
    name = "order_id"
    type = "S"
  }
  attribute {
    name = "status"
    type = "S"
  }

  global_secondary_index {
    name            = "by_status"
    projection_type = "ALL"

    key_schema {
      attribute_name = "status"
      key_type       = "HASH"
    }
    key_schema {
      attribute_name = "order_id"
      key_type       = "RANGE"
    }
  }
}

resource "aws_dynamodb_table" "standins" {
  name         = "${var.name}-standins"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"

  attribute {
    name = "PK"
    type = "S"
  }
}

# ---- queues and events ---------------------------------------------------------------------------------------------

resource "aws_sqs_queue" "dlq" {
  name                      = "${var.name}-orders-dlq"
  message_retention_seconds = 1209600
}

resource "aws_sqs_queue" "orders" {
  name                       = "${var.name}-orders"
  visibility_timeout_seconds = var.visibility_timeout

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq.arn
    maxReceiveCount     = 3
  })
}

resource "aws_sns_topic" "events" {
  name = "${var.name}-order-events"
}

resource "aws_cloudwatch_event_bus" "orders" {
  name = "${var.name}-orders"
}

# two queues stand for the consumers this service does not know: one on the topic, one on the bus
resource "aws_sqs_queue" "topic_consumer" {
  name = "${var.name}-topic-consumer"
}

resource "aws_sqs_queue" "bus_consumer" {
  name = "${var.name}-bus-consumer"
}

resource "aws_sns_topic_subscription" "topic_consumer" {
  topic_arn = aws_sns_topic.events.arn
  protocol  = "sqs"
  endpoint  = aws_sqs_queue.topic_consumer.arn
}

resource "aws_cloudwatch_event_rule" "confirmed" {
  name           = "${var.name}-order-confirmed"
  event_bus_name = aws_cloudwatch_event_bus.orders.name
  event_pattern  = jsonencode({ source = ["orders"], "detail-type" = ["OrderConfirmed"] })
}

resource "aws_cloudwatch_event_target" "confirmed" {
  rule           = aws_cloudwatch_event_rule.confirmed.name
  event_bus_name = aws_cloudwatch_event_bus.orders.name
  arn            = aws_sqs_queue.bus_consumer.arn
}

resource "aws_sqs_queue_policy" "topic_consumer" {
  queue_url = aws_sqs_queue.topic_consumer.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "sns.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.topic_consumer.arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_sns_topic.events.arn } }
    }]
  })
}

resource "aws_sqs_queue_policy" "bus_consumer" {
  queue_url = aws_sqs_queue.bus_consumer.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.bus_consumer.arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_cloudwatch_event_rule.confirmed.arn } }
    }]
  })
}

# ---- functions -----------------------------------------------------------------------------------------------------

data "archive_file" "code" {
  type        = "zip"
  source_dir  = "${path.module}/../../serverless"
  output_path = "${path.module}/build/orders.zip"
  excludes    = ["tests", "mutate.py", "pytest.ini", "requirements.txt", "README.md", ".pytest_cache", "orders/__pycache__", "orders/saga/__pycache__"]
}

resource "aws_cloudwatch_log_group" "function" {
  for_each          = toset(local.functions)
  name              = "/aws/lambda/${var.name}-${each.key}"
  retention_in_days = 1
}

data "aws_iam_policy_document" "assume_lambda" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

# one role per kind of function, each with only what that code calls
resource "aws_iam_role" "function" {
  for_each           = toset(["queue", "stream", "triage", "task"])
  name               = "${var.name}-${each.key}-role"
  assume_role_policy = data.aws_iam_policy_document.assume_lambda.json
}

resource "aws_iam_role_policy" "logs" {
  for_each = aws_iam_role.function
  name     = "logs"
  role     = each.value.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "arn:aws:logs:${var.region}:${local.account}:log-group:/aws/lambda/${var.name}-*:*"
    }]
  })
}

resource "aws_iam_role_policy" "queue" {
  name = "work"
  role = aws_iam_role.function["queue"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"], Resource = aws_sqs_queue.orders.arn },
      { Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem"], Resource = aws_dynamodb_table.orders.arn },
      { Effect = "Allow", Action = "states:StartExecution", Resource = aws_sfn_state_machine.saga.arn },
      { Effect = "Allow", Action = "states:DescribeExecution", Resource = "arn:aws:states:${var.region}:${local.account}:execution:${var.name}-order-saga:*" },
      { Effect = "Allow", Action = "sns:Publish", Resource = aws_sns_topic.events.arn },
      { Effect = "Allow", Action = "events:PutEvents", Resource = aws_cloudwatch_event_bus.orders.arn },
    ]
  })
}

resource "aws_iam_role_policy" "task" {
  name = "work"
  role = aws_iam_role.function["task"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"]
      Resource = [aws_dynamodb_table.orders.arn, aws_dynamodb_table.standins.arn]
    }]
  })
}

resource "aws_iam_role_policy" "stream" {
  name = "work"
  role = aws_iam_role.function["stream"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["dynamodb:DescribeStream", "dynamodb:GetRecords", "dynamodb:GetShardIterator", "dynamodb:ListStreams"], Resource = "${aws_dynamodb_table.orders.arn}/stream/*" },
      { Effect = "Allow", Action = ["dynamodb:PutItem", "dynamodb:DeleteItem"], Resource = aws_dynamodb_table.views.arn },
    ]
  })
}

resource "aws_iam_role_policy" "triage" {
  name = "work"
  role = aws_iam_role.function["triage"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["sqs:ReceiveMessage"], Resource = aws_sqs_queue.dlq.arn },
      {
        Effect = "Allow"
        Action = "bedrock:InvokeModel"
        # a cross region inference profile needs the profile and the model in each region it routes to
        Resource = [
          "arn:aws:bedrock:*::foundation-model/${var.foundation_model_id}",
          "arn:aws:bedrock:${var.region}:${local.account}:inference-profile/${var.model_id}",
        ]
      },
    ]
  })
}

resource "aws_lambda_function" "queue" {
  function_name    = "${var.name}-queue"
  role             = aws_iam_role.function["queue"].arn
  runtime          = "python3.13"
  handler          = "orders.aws.order_handler"
  filename         = data.archive_file.code.output_path
  source_code_hash = data.archive_file.code.output_base64sha256
  memory_size      = 256
  timeout          = 30

  environment {
    variables = {
      TABLE             = aws_dynamodb_table.orders.name
      STATE_MACHINE_ARN = aws_sfn_state_machine.saga.arn
      TOPIC_ARN         = aws_sns_topic.events.arn
      BUS_NAME          = aws_cloudwatch_event_bus.orders.name
    }
  }

  depends_on = [aws_cloudwatch_log_group.function, aws_iam_role_policy.logs, aws_iam_role_policy.queue]
}

resource "aws_lambda_function" "task" {
  for_each         = local.tasks
  function_name    = "${var.name}-${each.key}"
  role             = aws_iam_role.function["task"].arn
  runtime          = "python3.13"
  handler          = "orders.aws.task_handler"
  filename         = data.archive_file.code.output_path
  source_code_hash = data.archive_file.code.output_base64sha256
  memory_size      = 256
  timeout          = 15

  environment {
    variables = {
      TASK           = each.key
      TABLE          = aws_dynamodb_table.orders.name
      STANDINS_TABLE = aws_dynamodb_table.standins.name
    }
  }

  depends_on = [aws_cloudwatch_log_group.function, aws_iam_role_policy.logs, aws_iam_role_policy.task]
}

resource "aws_lambda_function" "stream" {
  function_name    = "${var.name}-stream"
  role             = aws_iam_role.function["stream"].arn
  runtime          = "python3.13"
  handler          = "orders.aws.stream_handler"
  filename         = data.archive_file.code.output_path
  source_code_hash = data.archive_file.code.output_base64sha256
  memory_size      = 128
  timeout          = 15

  environment {
    variables = { VIEW_TABLE = aws_dynamodb_table.views.name }
  }

  depends_on = [aws_cloudwatch_log_group.function, aws_iam_role_policy.logs, aws_iam_role_policy.stream]
}

resource "aws_lambda_function" "triage" {
  function_name    = "${var.name}-triage"
  role             = aws_iam_role.function["triage"].arn
  runtime          = "python3.13"
  handler          = "orders.aws.triage_handler"
  filename         = data.archive_file.code.output_path
  source_code_hash = data.archive_file.code.output_base64sha256
  memory_size      = 128
  timeout          = 60

  environment {
    variables = {
      DLQ_URL  = aws_sqs_queue.dlq.url
      MODEL_ID = var.model_id
    }
  }

  depends_on = [aws_cloudwatch_log_group.function, aws_iam_role_policy.logs, aws_iam_role_policy.triage]
}

resource "aws_lambda_event_source_mapping" "queue" {
  event_source_arn        = aws_sqs_queue.orders.arn
  function_name           = aws_lambda_function.queue.arn
  batch_size              = 5
  function_response_types = ["ReportBatchItemFailures"]
}

resource "aws_lambda_event_source_mapping" "stream" {
  event_source_arn        = aws_dynamodb_table.orders.stream_arn
  function_name           = aws_lambda_function.stream.arn
  starting_position       = "TRIM_HORIZON"
  batch_size              = 25
  function_response_types = ["ReportBatchItemFailures"]
}

resource "aws_cloudwatch_event_rule" "triage" {
  name                = "${var.name}-daily-triage"
  schedule_expression = "rate(1 day)"
}

resource "aws_cloudwatch_event_target" "triage" {
  rule = aws_cloudwatch_event_rule.triage.name
  arn  = aws_lambda_function.triage.arn
}

resource "aws_lambda_permission" "triage" {
  statement_id  = "AllowSchedule"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.triage.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.triage.arn
}

# ---- the saga ------------------------------------------------------------------------------------------------------

data "aws_iam_policy_document" "assume_states" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["states.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "saga" {
  name               = "${var.name}-saga-role"
  assume_role_policy = data.aws_iam_policy_document.assume_states.json
}

resource "aws_iam_role_policy" "saga" {
  name = "invoke-tasks"
  role = aws_iam_role.saga.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = [for f in aws_lambda_function.task : f.arn] }]
  })
}

resource "aws_sfn_state_machine" "saga" {
  name       = "${var.name}-order-saga"
  role_arn   = aws_iam_role.saga.arn
  definition = local.definition

  depends_on = [aws_iam_role_policy.saga]
}

# ---- what the operator commands and the proof read -------------------------------------------------------------------

output "queue_url" {
  value = aws_sqs_queue.orders.url
}
output "dlq_url" {
  value = aws_sqs_queue.dlq.url
}
output "table" {
  value = aws_dynamodb_table.orders.name
}
output "view_table" {
  value = aws_dynamodb_table.views.name
}
output "model_id" {
  value = var.model_id
}
output "state_machine_arn" {
  value = aws_sfn_state_machine.saga.arn
}
output "triage_function" {
  value = aws_lambda_function.triage.function_name
}
output "topic_consumer_url" {
  value = aws_sqs_queue.topic_consumer.url
}
output "bus_consumer_url" {
  value = aws_sqs_queue.bus_consumer.url
}
