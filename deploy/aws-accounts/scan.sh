#!/usr/bin/env bash
# LIFESPAN: permanent
# Cloud security scanning with Trivy (run from its Docker image, so nothing is installed): triage a scan of
# this Terraform, fix what is cheap, record what is accepted with a reason and an end date (.trivyignore.yaml),
# gate the rest, prove the gate by breaking a copy, and compare two container image tags for fixable CVEs.
# Needs Docker and internet access for Trivy's check and vulnerability databases.
set -euo pipefail
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'

HERE="$(cd "$(dirname "$0")" && pwd)"
HOST_HERE="$(cd "$HERE" && (pwd -W 2> /dev/null || pwd))"
TRIVY="${TRIVY_IMAGE:-aquasec/trivy:0.58.1}"
CACHE=trivy-cache-aws-accounts
SKIP=(--skip-dirs '**/.terraform' --skip-dirs '**/.proof-work' --skip-dirs drills)

step() { echo; echo "## $*"; }
cleanup() { docker volume rm -f $CACHE > /dev/null 2>&1 || true; rm -rf "$HERE/.proof-work/scan-control"; }
trap cleanup EXIT

trivy() { docker run --rm -v "$CACHE:/root/.cache" "$@"; }
# summary <json>: one line per finding, then the counts
summary() {
  python - "$1" << 'PYEOF'
import json, sys, collections
data = json.load(open(sys.argv[1]))
rows = []
for r in data.get("Results", []):
    for m in r.get("Misconfigurations", []) or []:
        rows.append((m["Severity"], m["ID"], r["Target"], m["Title"]))
order = {"CRITICAL": 0, "HIGH": 1, "MEDIUM": 2, "LOW": 3}
for sev, i, target, title in sorted(rows, key=lambda x: (order.get(x[0], 9), x[1], x[2])):
    print(f"  {sev:8} {i}  {target}  {title}")
c = collections.Counter(r[0] for r in rows)
print("  total", len(rows), dict(c))
PYEOF
}
scan_json() { # dir ignorefile outfile
  trivy -v "$1:/src:ro" "$TRIVY" config -q --format json --severity LOW,MEDIUM,HIGH,CRITICAL "${SKIP[@]}" \
    ${2:+--ignorefile "/src/$2"} /src > "$3"
}

TMP="$HERE/.proof-work"; TMPW="$HOST_HERE/.proof-work"
mkdir -p "$TMP"
echo "# $(date -u +%Y-%m-%dT%H:%M:%SZ)  $(trivy "$TRIVY" --version | head -1)"

step "1. the raw scan of the stack, its modules and the state bootstrap (no ignore file)"
scan_json "$HOST_HERE" "" "$TMP/raw.json"
summary "$TMPW/raw.json"

step "2. after triage: fixed in code (customer managed key with rotation for the bucket and log groups, container insights), accepted with a reason and an end date in .trivyignore.yaml"
scan_json "$HOST_HERE" ".trivyignore.yaml" "$TMP/triaged.json"
summary "$TMPW/triaged.json"
left="$(python -c "import json;d=json.load(open('$TMPW/triaged.json'));print(sum(len(r.get('Misconfigurations') or []) for r in d.get('Results',[])))")"
[ "$left" = "0" ] && echo "the gate passes: nothing unreviewed is left" || { echo "unreviewed findings left"; exit 1; }
echo "accepted entries: $(grep -c '^  - id:' "$HERE/.trivyignore.yaml"), each with a statement and an expiry date"

step "3. the gate must fail when someone makes it worse: a copy with key rotation switched off and a public bucket policy allowed"
CTL="$TMP/scan-control"
rm -rf "$CTL"; mkdir -p "$CTL"
cp -r "$HERE/modules" "$HERE/stack" "$HERE/bootstrap" "$HERE/.trivyignore.yaml" "$CTL/"
rm -rf "$CTL/stack/.terraform" "$CTL/bootstrap/.terraform"
HOST_CTL="$(cd "$CTL" && (pwd -W 2> /dev/null || pwd))"
python - "$HOST_CTL" << 'PYEOF'
import sys, pathlib
root = pathlib.Path(sys.argv[1])
p = root / "modules/baseline/main.tf"
t = p.read_text(encoding="utf-8")
assert "enable_key_rotation     = true" in t
p.write_text(t.replace("enable_key_rotation     = true", "enable_key_rotation     = false"), encoding="utf-8")
p = root / "modules/baseline/main.tf"
t = p.read_text(encoding="utf-8")
assert "block_public_policy     = true" in t
p.write_text(t.replace("block_public_policy     = true", "block_public_policy     = false"), encoding="utf-8")
PYEOF
set +e
trivy -v "$HOST_CTL:/src:ro" "$TRIVY" config -q --format json --severity LOW,MEDIUM,HIGH,CRITICAL "${SKIP[@]}" \
  --ignorefile /src/.trivyignore.yaml --exit-code 1 /src > "$TMP/control.json"
code=$?
set -e
summary "$TMPW/control.json"
echo "trivy exit code on the broken copy: ${code}"
[ "$code" = "1" ]

step "4. container images: the same service on an older and a newer nginx tag, fixable HIGH and CRITICAL CVEs only"
for tag in nginx:1.27.0-alpine nginx:stable-alpine; do
  trivy "$TRIVY" image -q --image-src remote --severity HIGH,CRITICAL --ignore-unfixed --format json "$tag" > "$TMP/image.json" 2> /dev/null || true
  python - "$tag" "$TMPW/image.json" << 'PYEOF'
import json, sys, collections
tag, path = sys.argv[1], sys.argv[2]
d = json.load(open(path))
rows = [(v["Severity"], v["VulnerabilityID"], v["PkgName"], v["InstalledVersion"], v.get("FixedVersion", "")) for r in d.get("Results", []) for v in r.get("Vulnerabilities") or []]
c = collections.Counter(r[0] for r in rows)
os_ = d.get("Metadata", {}).get("OS", {})
print(f"{tag}: {os_.get('Family','?')} {os_.get('Name','?')}: {len(rows)} fixable HIGH or CRITICAL {dict(c)}")
for r in rows[:4]:
    print("   ", *r)
PYEOF
done
echo "(a container image is not patched in place: the fix is a rebuild on the newer base tag, then a rolling deploy)"

rm -rf "$TMP/raw.json" "$TMP/triaged.json" "$TMP/control.json" "$TMP/image.json"
echo; echo "security scan proof passed"
