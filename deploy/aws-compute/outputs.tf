output "api_url" {
  description = "Base URL of the HTTP API in front of the Lambda function."
  value       = aws_apigatewayv2_api.orders.api_endpoint
}

output "function_name" {
  value = aws_lambda_function.orders_api.function_name
}

output "log_group" {
  value = aws_cloudwatch_log_group.function.name
}

output "view_table" {
  value = aws_dynamodb_table.views.name
}

output "instance_id" {
  value = aws_instance.web.id
}

output "instance_url" {
  description = "Where the instance answers, reachable only from allowed_cidr."
  value       = "http://${aws_instance.web.public_ip}:${var.instance_port}"
}
