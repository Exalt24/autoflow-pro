"""A small order pipeline on AWS building blocks: SQS, Lambda handlers, DynamoDB, Step Functions and Bedrock.

Written from the public AWS documentation and tested against the moto emulator and stand-in clients.
Only lambda_api.py (the strangler router) has run on a real AWS account, once, see docs/aws-lambda-ec2.md.
"""
