# Reaching a machine: SSH in the lab, Tailscale between my own PCs

The machine in this lab is managed over SSH with a key and no password. The step that proves it is in [`scripts/verify_node.mjs`](../scripts/verify_node.mjs) and its output is in [`test-runs/`](test-runs).

## SSH inside the lab

The image installs `openssh-server` and a drop-in at `/etc/ssh/sshd_config.d/10-fleet.conf` with `PasswordAuthentication no` and `PermitRootLogin prohibit-password`. `ssh.service` is enabled like the other units. The verify run makes a fresh ed25519 key, appends it to `authorized_keys`, logs in with it and reads `systemctl is-active node-agent chromium xvfb` over the connection. A second attempt that offers only a password is refused with `Permission denied`.

## Tailscale between my own machines

Tailscale is not inside this container. I use it on my own two Windows PCs and a phone: they share one tailnet, which is how one PC reaches the other for remote desktop without opening a port on a router. On 2026-12-19, with Tailscale 1.104.7 on one PC, this answered:

```
tailscale ping -c 3 <the other PC>
pong from <the other PC> via [direct IPv6 address]:41641 in 16ms
```

`via` followed by an address and no relay name means the two PCs found a direct path through NAT. Tailscale is WireGuard underneath, and the WireGuard side (a hub and a site router behind NAT, a keepalive, a handshake that is older than it looks) is measured in [camera-fleet-lab](https://github.com/Exalt24/camera-fleet-lab).

## Not done

- No Tailscale node runs inside the container, so SSH in the lab is reached over the Docker network, not over a tailnet.
- Tailscale SSH and access control lists are not set up on my tailnet.
- One operator key, no certificate authority, no key rotation.
