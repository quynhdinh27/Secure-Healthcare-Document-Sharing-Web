terraform {
  required_version = ">= 1.10, < 2.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region              = "ap-south-1"
  allowed_account_ids = [var.project_account_id]
}
variable "project_account_id" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.project_account_id))
    error_message = "Use the 12-digit project account ID, not the management account ID."
  }
}
