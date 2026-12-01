data "aws_ssm_parameter" "al2023" {
  count = var.ami_id == null ? 1 : 0
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

locals {
  ami_id = coalesce(var.ami_id, one(data.aws_ssm_parameter.al2023[*].value))
}

# A VPC of its own with one public subnet, so the stack does not depend on the default VPC of the account and
# terraform destroy leaves nothing behind. A VPC, subnet, route table and internet gateway cost nothing.
resource "aws_vpc" "this" {
  cidr_block = "10.30.0.0/24"

  tags = { Name = "${var.name}-vpc" }
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
}

resource "aws_subnet" "public" {
  vpc_id                  = aws_vpc.this.id
  cidr_block              = "10.30.0.0/25"
  map_public_ip_on_launch = true

  tags = { Name = "${var.name}-public" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }
}

resource "aws_route_table_association" "public" {
  subnet_id      = aws_subnet.public.id
  route_table_id = aws_route_table.public.id
}

# One port, one source address. No SSH and no egress rule at all: the instance installs nothing and calls nothing.
resource "aws_security_group" "instance" {
  name        = "${var.name}-instance"
  description = "One port from one address, nothing else in or out"
  vpc_id      = aws_vpc.this.id
}

resource "aws_vpc_security_group_ingress_rule" "page" {
  security_group_id = aws_security_group.instance.id
  description       = "page and health route, from the one allowed address"
  cidr_ipv4         = var.allowed_cidr
  from_port         = var.instance_port
  to_port           = var.instance_port
  ip_protocol       = "tcp"
}

resource "aws_instance" "web" {
  ami                         = local.ami_id
  instance_type               = var.instance_type
  subnet_id                   = aws_subnet.public.id
  vpc_security_group_ids      = [aws_security_group.instance.id]
  associate_public_ip_address = true

  # the metadata service needs a session token (IMDSv2), and the root volume is encrypted
  metadata_options {
    http_endpoint = "enabled"
    http_tokens   = "required"
  }

  root_block_device {
    volume_size = 8
    volume_type = "gp3"
    encrypted   = true
  }

  user_data = templatefile("${path.module}/ec2/user_data.sh.tftpl", {
    port      = var.instance_port
    server_py = file("${path.module}/ec2/health_server.py")
  })
  user_data_replace_on_change = true

  tags = { Name = "${var.name}-web" }
}
