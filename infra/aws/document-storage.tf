# Two private buckets. "documents" holds only ciphertext encrypted in the browser.
# "backups" holds nightly database dumps. Wrapped document keys stay in MySQL.
locals {
  buckets = {
    documents = "Encrypted documents"
    backups   = "Database backups"
  }
}

resource "aws_s3_bucket" "app" {
  for_each      = local.buckets
  bucket        = "medkey-${each.key}-${var.project_account_id}-ap-south-1"
  force_destroy = false
  tags          = { Project = "MedKey", Name = "MedKey ${lower(each.value)}" }
  lifecycle { prevent_destroy = true }
}

resource "aws_s3_bucket_public_access_block" "app" {
  for_each                = aws_s3_bucket.app
  bucket                  = each.value.id
  block_public_acls       = true
  ignore_public_acls      = true
  block_public_policy     = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "app" {
  for_each = aws_s3_bucket.app
  bucket   = each.value.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

resource "aws_s3_bucket_versioning" "app" {
  for_each = aws_s3_bucket.app
  bucket   = each.value.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_policy" "tls_only" {
  for_each = merge(aws_s3_bucket.app, { state = aws_s3_bucket.state })
  bucket   = each.value.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyPlainHttp"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [each.value.arn, "${each.value.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
  depends_on = [aws_s3_bucket_public_access_block.app, aws_s3_bucket_public_access_block.state]
}

# A document deleted in the app stays recoverable for 7 days, matching the
# 7 nightly database backups kept on the host. After that S3 removes it for good.
resource "aws_s3_bucket_lifecycle_configuration" "documents" {
  bucket = aws_s3_bucket.app["documents"].id
  rule {
    id     = "remove-deleted-documents"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration { noncurrent_days = 7 }
    expiration { expired_object_delete_marker = true }
    abort_incomplete_multipart_upload { days_after_initiation = 1 }
  }
  depends_on = [aws_s3_bucket_versioning.app]
}

resource "aws_s3_bucket_lifecycle_configuration" "backups" {
  bucket = aws_s3_bucket.app["backups"].id
  rule {
    id     = "keep-30-days"
    status = "Enabled"
    filter {}
    expiration { days = 30 }
    noncurrent_version_expiration { noncurrent_days = 1 }
    abort_incomplete_multipart_upload { days_after_initiation = 1 }
  }
  depends_on = [aws_s3_bucket_versioning.app]
}

# The host uses temporary credentials from this role, so no access key is stored on it.
resource "aws_iam_role" "host" {
  name = "${local.name}-host"
  tags = local.tags
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "host_storage" {
  name = "storage"
  role = aws_iam_role.host.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Without s3:DeleteObjectVersion the host cannot erase a file permanently.
        Sid      = "ReadWriteCiphertext"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = "${aws_s3_bucket.app["documents"].arn}/*"
      },
      {
        # Needed for the readiness check and to tell a missing object from a denied one.
        Sid      = "CheckDocumentsBucket"
        Effect   = "Allow"
        Action   = "s3:ListBucket"
        Resource = aws_s3_bucket.app["documents"].arn
      },
      {
        # The host can add a backup but cannot read or delete one.
        Sid      = "AddDatabaseBackups"
        Effect   = "Allow"
        Action   = "s3:PutObject"
        Resource = "${aws_s3_bucket.app["backups"].arn}/*"
      },
    ]
  })
}

resource "aws_iam_instance_profile" "host" {
  name = aws_iam_role.host.name
  role = aws_iam_role.host.name
  tags = local.tags
}

output "documents_bucket" { value = aws_s3_bucket.app["documents"].id }
output "backups_bucket" { value = aws_s3_bucket.app["backups"].id }
