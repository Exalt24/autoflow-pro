locals {
  function_name = "${var.name}-orders-api"
  view_table    = "${var.name}-order-views"

  # The rows the legacy side keeps in serverless/orders/lambda_api.py, so both sides answer the same call the same way.
  seed_orders = {
    "cust-100/ord-1001" = { customer_id = "cust-100", order_id = "ord-1001", status = "CONFIRMED", total_cents = 4599 }
    "cust-100/ord-1002" = { customer_id = "cust-100", order_id = "ord-1002", status = "PENDING", total_cents = 1250 }
    "cust-200/ord-2001" = { customer_id = "cust-200", order_id = "ord-2001", status = "CANCELLED", total_cents = 9900 }
  }
}

# The read model table of serverless/orders/readmodel.py (same keys and the by_status index), on demand billing.
resource "aws_dynamodb_table" "views" {
  name         = local.view_table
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

resource "aws_dynamodb_table_item" "seed" {
  for_each   = local.seed_orders
  table_name = aws_dynamodb_table.views.name
  hash_key   = aws_dynamodb_table.views.hash_key
  range_key  = aws_dynamodb_table.views.range_key

  item = jsonencode({
    customer_id = { S = each.value.customer_id }
    order_id    = { S = each.value.order_id }
    status      = { S = each.value.status }
    version     = { N = "1" }
    total_cents = { N = tostring(each.value.total_cents) }
    line_count  = { N = "1" }
    created_at  = { S = "2026-12-01" }
  })
}

# The package is the orders/ folder only: no tests, no requirements, no emulator. boto3 comes with the runtime.
data "archive_file" "function" {
  type        = "zip"
  source_dir  = "${path.module}/../../serverless"
  output_path = "${path.module}/build/function.zip"
  excludes    = ["tests", "mutate.py", "pytest.ini", "requirements.txt", "README.md", ".pytest_cache", "orders/__pycache__", "orders/saga/__pycache__"]
}

resource "aws_cloudwatch_log_group" "function" {
  name              = "/aws/lambda/${local.function_name}"
  retention_in_days = var.log_retention_days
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

# Only what the handler does: write its own log group and read the one table (and its index).
data "aws_iam_policy_document" "function" {
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.function.arn}:*"]
  }

  statement {
    actions   = ["dynamodb:GetItem", "dynamodb:Query"]
    resources = [aws_dynamodb_table.views.arn, "${aws_dynamodb_table.views.arn}/index/*"]
  }
}

resource "aws_iam_role" "function" {
  name               = "${local.function_name}-role"
  assume_role_policy = data.aws_iam_policy_document.assume_lambda.json
}

resource "aws_iam_role_policy" "function" {
  name   = "${local.function_name}-access"
  role   = aws_iam_role.function.id
  policy = data.aws_iam_policy_document.function.json
}

resource "aws_lambda_function" "orders_api" {
  function_name    = local.function_name
  role             = aws_iam_role.function.arn
  runtime          = "python3.12"
  handler          = "orders.lambda_api.handler"
  filename         = data.archive_file.function.output_path
  source_code_hash = data.archive_file.function.output_base64sha256
  memory_size      = 128
  timeout          = 10

  environment {
    variables = {
      VIEW_TABLE  = aws_dynamodb_table.views.name
      ROUTE_MODES = jsonencode(var.route_modes)
    }
  }

  # the log group exists, with its retention, before the function can write to it
  depends_on = [aws_cloudwatch_log_group.function, aws_iam_role_policy.function]
}

resource "aws_apigatewayv2_api" "orders" {
  name          = "${var.name}-orders-http"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_integration" "orders" {
  api_id                 = aws_apigatewayv2_api.orders.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.orders_api.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "default" {
  api_id    = aws_apigatewayv2_api.orders.id
  route_key = "$default"
  target    = "integrations/${aws_apigatewayv2_integration.orders.id}"
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.orders.id
  name        = "$default"
  auto_deploy = true

  # a small ceiling, because the route has no authorizer
  default_route_settings {
    throttling_burst_limit = 20
    throttling_rate_limit  = 10
  }
}

resource "aws_lambda_permission" "apigw" {
  statement_id  = "AllowHttpApiInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.orders_api.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.orders.execution_arn}/*/*"
}
