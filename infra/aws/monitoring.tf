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
  alarm_actions      = ["arn:aws:automate:ap-south-1:ec2:reboot"]
  tags               = local.tags
}

# Shows monthly spending before credits. Add an email subscriber to receive alerts.
resource "aws_budgets_budget" "monthly" {
  name         = "medkey-monthly"
  budget_type  = "COST"
  time_unit    = "MONTHLY"
  limit_amount = "25"
  limit_unit   = "USD"
  cost_types {
    include_credit = false
    include_refund = false
  }
}
