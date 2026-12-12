# Operations drills

Four small labs that run on one machine in Docker, each built to be broken on purpose and fixed from the tools a person would use on a real server. None of them touch a cloud account.

| Lab | What it does | Run it |
| --- | --- | --- |
| `postgres-recovery/` | A logical backup restored into a new server and compared row for row, then WAL archiving with a base backup, a bad `DELETE`, and a point in time restore to just before it. A control restore aimed after the mistake must replay the `DELETE`. | `bash deploy/ops-lab/postgres-recovery/drill.sh` |
| `openvpn-lab/` | A remote site connecting to a cloud network over OpenVPN: certificates and a CRL, a pushed route, a missing return route, a client from another CA, a revoked certificate, a lossy link, an outage the keepalive has to recover from, and a path that drops big packets. | `bash deploy/ops-lab/openvpn-lab/lab.sh` |
| `jenkins/` | A Jenkins controller and an inbound agent, a declarative `Jenkinsfile` and a scripted one (Groovy) gating the Terraform in `deploy/aws-accounts`, each run once green and once broken on purpose. | `python deploy/ops-lab/jenkins/lab.py` |
| `../aws-accounts/scan.sh` | Trivy over the Terraform and two container image tags, with an expiring ignore file and a gate. | `bash deploy/aws-accounts/scan.sh` |

Captured output of each run is in [docs/test-runs](../../docs/test-runs). The multi-account Terraform they sit beside is in [../aws-accounts](../aws-accounts/README.md).

## Not tested

- Everything is one machine and one Docker network pair. There is no real cellular link, no real cloud provider and no second site; `tc netem` delay, loss and a smaller interface MTU stand in for a poor link.
- The PostgreSQL drill uses a 200,000 row table, so a restore takes seconds. It says nothing about a database of hundreds of gigabytes, about backup tooling such as pgBackRest or a managed service's snapshots, or about replication.
- The OpenVPN lab uses UDP with `tls-crypt` and ECDSA certificates. It does not cover a TCP tunnel, a site-to-site setup with routes on both sides, or a high availability pair.
- Jenkins ran with security off on a loopback port inside the lab. The pipelines copy the sources from a mounted folder instead of checking out a repository, and no deployment stage runs.
- Trivy findings were read and judged by me; a different scanner would report a different list, and a posture product such as Wiz also reads a live account, which this does not.
