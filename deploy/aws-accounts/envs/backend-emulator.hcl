# Added only for the emulator run: pass as a second -backend-config.
endpoints = {
  s3  = "http://localhost:5000"
  sts = "http://localhost:5000"
}
use_path_style              = true
skip_credentials_validation = true
skip_requesting_account_id  = true
skip_metadata_api_check     = true
skip_s3_checksum            = true
