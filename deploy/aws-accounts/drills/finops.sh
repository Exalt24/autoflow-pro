#!/usr/bin/env bash
# LIFESPAN: permanent
# Drill: cost hygiene. The applied dev account is clean; someone leaves a volume, an Elastic IP and a log
# group that never expires; the scan finds exactly those, they are removed, and the scan is clean again.
set -euo pipefail
source "$(cd "$(dirname "$0")/.." && pwd)/lib.sh"
SCAN="$PY $ROOT/drills/finops_scan.py"
ACCT=111111111111

step "1. the account as Terraform left it: nothing idle"
$SCAN $ACCT

step "2. waste appears (an unattached 100 GiB volume, an idle Elastic IP, a log group with no expiry)"
$SCAN $ACCT --seed
set +e
$SCAN $ACCT
code=$?
set -e
echo "scan exit code ${code} (1 means findings)"
[ "$code" = "1" ]

step "3. remove it and scan again"
$SCAN $ACCT --clean
$SCAN $ACCT
