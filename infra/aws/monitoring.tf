# Restart the operating system when it stops responding. AWS already moves the
# instance to other hardware on a host failure, but does not restart a frozen system.
resource "aws_cloudwatch_metric_alarm" "frozen_host" {
  alarm_name          = "${local.name}-frozen"
  alarm_description   = "Reboot MedKey after the instance check fails for 3 minutes."
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_Instance"
  dimensions          = { InstanceId = aws_instance.medkey.id }
  statistic           = "Maximum"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  period              = 60
  evaluation_periods  = 3
  # A stopped instance reports no data and must stay stopped.
  treat_missing_data = "notBreaching"
  alarm_actions      = ["arn:aws:automate:ap-south-1:ec2:reboot", aws_sns_topic.alerts.arn]
  ok_actions         = [aws_sns_topic.alerts.arn]
  tags               = local.tags
}

variable "alert_emails" {
  description = "People who receive alerts. Keep the addresses in terraform.tfvars, not in Git."
  type        = list(string)
  default     = []
}

resource "aws_sns_topic" "alerts" {
  name = "${local.name}-alerts"
  tags = local.tags
}

# AWS sends each address a confirmation link. Nothing else arrives until it is opened.
resource "aws_sns_topic_subscription" "email" {
  for_each  = toset(var.alert_emails)
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = each.value
}

# Counts the backups that really reached S3, so a stopped server or a broken timer
# is noticed as well as a failed upload.
resource "aws_s3_bucket_notification" "backups" {
  bucket      = aws_s3_bucket.app["backups"].id
  eventbridge = true
}

resource "aws_cloudwatch_event_rule" "backup_stored" {
  name        = "${local.name}-backup-stored"
  description = "Matches each MedKey database backup stored in S3."
  event_pattern = jsonencode({
    source      = ["aws.s3"]
    detail-type = ["Object Created"]
    detail      = { bucket = { name = [aws_s3_bucket.app["backups"].id] } }
  })
  tags = local.tags
}

resource "aws_cloudwatch_metric_alarm" "backup_missing" {
  alarm_name          = "${local.name}-backup-missing"
  alarm_description   = "No MedKey database backup reached S3 in the last 26 hours."
  namespace           = "AWS/Events"
  metric_name         = "TriggeredRules"
  dimensions          = { RuleName = aws_cloudwatch_event_rule.backup_stored.name }
  statistic           = "Sum"
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  period              = 3600
  evaluation_periods  = 26
  # An hour without a backup reports no data. All 26 hours must be empty to raise the alarm.
  treat_missing_data = "breaching"
  alarm_actions      = [aws_sns_topic.alerts.arn]
  ok_actions         = [aws_sns_topic.alerts.arn]
  tags               = local.tags
}

# Shows monthly spending before credits. Email goes out when the month is
# on course to pass the limit, and again once it has.
resource "aws_budgets_budget" "monthly" {
  name         = "medkey-monthly"
  budget_type  = "COST"
  time_unit    = "MONTHLY"
  limit_amount = "75"
  limit_unit   = "USD"
  cost_types {
    include_credit = false
    include_refund = false
  }
  dynamic "notification" {
    for_each = length(var.alert_emails) > 0 ? ["FORECASTED", "ACTUAL"] : []
    content {
      notification_type          = notification.value
      comparison_operator        = "GREATER_THAN"
      threshold                  = 100
      threshold_type             = "PERCENTAGE"
      subscriber_email_addresses = var.alert_emails
    }
  }
}
