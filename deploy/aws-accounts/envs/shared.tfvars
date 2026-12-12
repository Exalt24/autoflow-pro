# The account that holds IAM Identity Center. Only this one carries the permission sets and assignments.
env                          = "shared"
security_account_id          = "333333333333"
deployer_role_arn            = "arn:aws:iam::333333333333:role/terraform-deployer"
enable_identity_center       = true
identity_center_instance_arn = "arn:aws:sso:::instance/ssoins-7223f1a0c1d2e3f4"

permission_sets = {
  ReadOnly = {
    description         = "Look, do not touch"
    session_duration    = "PT4H"
    managed_policy_arns = ["arn:aws:iam::aws:policy/ReadOnlyAccess"]
  }
  Operator = {
    description         = "Day to day operations, no IAM"
    session_duration    = "PT2H"
    managed_policy_arns = ["arn:aws:iam::aws:policy/PowerUserAccess"]
  }
}

# group ids are the Identity Store group ids; these are placeholders
assignments = [
  { group_id = "90670a1b2c-11111111-2222-3333-4444-555566667777", permission_set = "Operator", account_id = "111111111111" },
  { group_id = "90670a1b2c-11111111-2222-3333-4444-555566667777", permission_set = "ReadOnly", account_id = "222222222222" },
  { group_id = "90670a1b2c-77777777-8888-9999-aaaa-bbbbccccdddd", permission_set = "ReadOnly", account_id = "111111111111" },
  { group_id = "90670a1b2c-77777777-8888-9999-aaaa-bbbbccccdddd", permission_set = "ReadOnly", account_id = "222222222222" },
]
