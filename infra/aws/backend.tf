terraform {
  backend "s3" {
    key          = "medkey/mumbai/terraform.tfstate"
    region       = "ap-south-1"
    encrypt      = true
    use_lockfile = true
  }
}
