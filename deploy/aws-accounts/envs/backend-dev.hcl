# State for the dev account. Each account keeps its own state object in one bucket in the shared account.
bucket       = "tfstate-shared"
key          = "accounts/dev/terraform.tfstate"
region       = "ap-southeast-2"
encrypt      = true
use_lockfile = true
