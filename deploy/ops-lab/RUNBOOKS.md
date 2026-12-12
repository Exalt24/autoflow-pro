# Runbooks

Short incident notes written from the drills in this folder, so the steps that were run once are the steps on the page. Each one says how to tell it is this problem, what to do, and how to know it worked.

## A bad write or delete in PostgreSQL

Tell: a table has far fewer rows than it should, and the application log shows the delete or update that did it with a time.

1. Stop the writers that could make it worse. Do not restore over the live server.
2. Find the last good moment from the log, and the newest base backup older than that.
3. Restore the base backup into a new data directory with `recovery_target_time` set to just before the bad transaction, `recovery_target_action = 'promote'` and a `restore_command` that reads the WAL archive (`postgres-recovery/drill.sh` does this in step 3).
4. Compare row counts and a checksum of the table with what the application expects, then decide whether to copy the lost rows back or switch to the restored server.

Worked when: the restored table matches the state before the mistake. Anything written after the target time is not in it, which is the price of the method. The control restore in the drill shows that a target after the mistake replays the mistake.

## A site cannot reach the cloud network over the VPN

Tell: the tunnel is up (`ip -br addr show tun0`, the log says `Initialization Sequence Completed`) and ping to the server's tunnel address works, but requests to a cloud host time out.

1. On the cloud host, `tcpdump` the port. If the requests arrive from the VPN address and nothing comes back, the host has no route to the VPN network: `ip route get <vpn address>` shows the default gateway. Add the route through the VPN server (or masquerade on the server).
2. If nothing arrives, check that the server pushes the route (`ip route` on the client) and that forwarding is on (`sysctl net.ipv4.ip_forward`).
3. If small requests work and large ones hang, suspect a path that drops big packets: probe with `ping -M do -s <size>` through the tunnel and set `mssfix` lower on the client.
4. If the client cannot connect at all, read the server log: a certificate from another CA, an expired or revoked one, and a wrong `tls-crypt` key each say so there.

Worked when: the request goes through and `ip route get` points at the VPN server.

## Revoking a site's VPN certificate

Revoke it in the CA (`easyrsa revoke <name>`), regenerate the CRL (`easyrsa gen-crl`), copy the CRL to the server. The server reads the CRL on each new connection, so the next connect is refused with `certificate revoked`; a tunnel already up stays up until it restarts, so also restart that client session.

## Terraform state is damaged or lost

Tell: a plan wants to create things that exist, or a resource shows as new after someone ran `terraform state rm`.

1. Do not apply. A create of something that exists fails halfway and makes the state worse.
2. List the versions of the state object in the state bucket (`aws s3api list-object-versions`) and pick the last one from before the damage.
3. Copy that version back over the current object.
4. Run a plan: no changes means the state matches the world again.

Worked when: `terraform plan -detailed-exitcode` exits 0. The state bucket is versioned for this reason; if it were not, the only way back would be `terraform import` for each resource.

## A new ECS task definition does not become healthy

The service has a deployment circuit breaker with rollback, so a failing deployment returns to the last working task definition by itself. Check the service events, then the log group of the service (`/ecs/<name>`) for the failing task, fix the image or its settings, and deploy a new tag. If the service itself is wedged, `terraform apply -replace=module.service[0].aws_ecs_service.this` rebuilds only the service and leaves the cluster, role and log group alone.
