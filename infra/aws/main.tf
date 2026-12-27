variable "subnet_id" { type = string }
variable "ami_id" { type = string }
variable "ssh_public_key" {
  type = string
  validation {
    condition     = startswith(var.ssh_public_key, "ssh-ed25519 ")
    error_message = "Supply the deploy operator's public Ed25519 key."
  }
}
variable "ssh_cidr" {
  type = string
  validation {
    condition     = can(cidrnetmask(var.ssh_cidr)) && endswith(var.ssh_cidr, "/32")
    error_message = "Use one operator IPv4 address with a /32 prefix."
  }
}
data "aws_subnet" "selected" { id = var.subnet_id }
locals {
  name = "medkey-demo-mumbai"
  tags = { Name = local.name, Project = "MedKey" }
  ingress = {
    ssh   = { port = 22, cidr = var.ssh_cidr, description = "MedKey-deploy" }
    http  = { port = 80, cidr = "0.0.0.0/0", description = "ACME-redirect" }
    https = { port = 443, cidr = "0.0.0.0/0", description = "HTTPS" }
  }
}
resource "aws_security_group" "web" {
  name        = local.name
  description = "MedKey HTTPS demo"
  vpc_id      = data.aws_subnet.selected.vpc_id
  tags        = local.tags
}
resource "aws_vpc_security_group_ingress_rule" "ingress" {
  for_each          = local.ingress
  security_group_id = aws_security_group.web.id
  ip_protocol       = "tcp"
  from_port         = each.value.port
  to_port           = each.value.port
  description       = each.value.description
  cidr_ipv4         = each.value.cidr
}
resource "aws_vpc_security_group_egress_rule" "outbound" {
  security_group_id = aws_security_group.web.id
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}
resource "aws_key_pair" "operator" {
  key_name   = local.name
  public_key = var.ssh_public_key
  tags       = local.tags
  lifecycle {
    prevent_destroy = true
    # EC2 imports may omit the public key. Rotate authorized_keys on the host first.
    ignore_changes = [public_key]
  }
}
resource "aws_instance" "medkey" {
  ami                    = var.ami_id
  instance_type          = "c7i-flex.large" # 2 vCPU, 4 GB. One of the types the AWS Free Plan allows.
  subnet_id              = data.aws_subnet.selected.id
  key_name               = aws_key_pair.operator.key_name
  vpc_security_group_ids = [aws_security_group.web.id]
  iam_instance_profile   = aws_iam_instance_profile.host.name
  # Blocks termination from the Console or CLI. The disk also outlives the instance.
  disable_api_termination = true
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
  root_block_device {
    volume_size           = 20
    volume_type           = "gp3"
    encrypted             = true
    delete_on_termination = false
    tags                  = local.tags
  }
  tags = local.tags
  lifecycle { prevent_destroy = true }
}
resource "aws_eip" "web" {
  domain = "vpc"
  tags   = local.tags
  lifecycle { prevent_destroy = true }
}
resource "aws_eip_association" "web" {
  allocation_id = aws_eip.web.id
  instance_id   = aws_instance.medkey.id
}
output "url" { value = "https://${aws_eip.web.public_ip}" }
output "instance_id" { value = aws_instance.medkey.id }

variable "power_state" {
  description = "Persist the desired power state in terraform.tfvars before applying."
  type        = string
  default     = "running"
  validation {
    condition     = contains(["running", "stopped"], var.power_state)
    error_message = "Choose running or stopped."
  }
}

resource "aws_ec2_instance_state" "power" {
  instance_id = aws_instance.medkey.id
  state       = var.power_state
}
