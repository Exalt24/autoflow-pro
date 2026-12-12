#!/usr/bin/env bash
# LIFESPAN: permanent
# A remote site connecting to a cloud network over OpenVPN, built and broken on purpose in Docker:
#   a certificate authority and certificates, a server that pushes a route, a return route that is missing,
#   a client from the wrong CA, a revoked certificate, a lossy and delayed link, an outage the keepalive has
#   to recover from, and a path that black-holes big packets. Each fault is diagnosed from the tools a
#   person would use (ip route, tcpdump, the server log, ping with the do-not-fragment bit) and then fixed.
# Needs Docker with /dev/net/tun and NET_ADMIN (Docker Desktop on Windows or Linux). Removes everything on exit.
set -euo pipefail
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'

HERE="$(cd "$(dirname "$0")" && pwd)"
S=vpnlab-server C=vpnlab-site A=vpnlab-app

step() { echo; echo "## $*"; }
cleanup() {
  docker rm -f $S $C $A > /dev/null 2>&1 || true
  docker network rm vpnlab-internet vpnlab-cloud > /dev/null 2>&1 || true
  docker volume rm -f vpnlab-pki > /dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

echo "# $(date -u +%Y-%m-%dT%H:%M:%SZ)  $(docker run --rm alpine:3.20 sh -c 'apk add --no-cache -q openvpn > /dev/null 2>&1; openvpn --version | head -1')"

step "build the image, make the certificates (a CA, a server, two sites, and an unrelated rogue CA)"
docker build -q -t vpnlab "$(cd "$HERE" && (pwd -W 2> /dev/null || pwd))" > /dev/null
docker volume create vpnlab-pki > /dev/null
docker run --rm -v vpnlab-pki:/pki vpnlab pki

step "two networks: the 'internet' the site sits on, and the cloud network the app sits on"
docker network create --subnet 172.28.10.0/24 vpnlab-internet > /dev/null
docker network create --subnet 172.28.20.0/24 vpnlab-cloud > /dev/null
docker run -d --name $A --network vpnlab-cloud --ip 172.28.20.10 --cap-add NET_ADMIN vpnlab app > /dev/null
docker run -d --name $S --network vpnlab-internet --ip 172.28.10.2 --cap-add NET_ADMIN \
  --device /dev/net/tun --sysctl net.ipv4.ip_forward=1 -v vpnlab-pki:/pki:ro vpnlab server > /dev/null
docker network connect --ip 172.28.20.2 vpnlab-cloud $S
docker run -d --name $C --network vpnlab-internet --ip 172.28.10.50 --cap-add NET_ADMIN \
  --device /dev/net/tun -v vpnlab-pki:/pki:ro vpnlab idle > /dev/null
for _ in $(seq 1 40); do docker exec $S cat /tmp/server.log | grep -q "Initialization Sequence Completed" && break; sleep 0.25; done

step "1. the site connects: tunnel address, the route the server pushed"
docker exec $C vpn-client site1
docker exec $C ip -br addr show tun0
docker exec $C ip route | grep -E "172.28.20.0|10.8.0.0"
docker exec $C ping -c 2 -q 10.8.0.1 | tail -2

step "2. fault: the tunnel is up but the app does not answer (the app has no route back to the VPN addresses)"
docker exec $A sh -c "timeout 6 tcpdump -ni eth0 -c 3 'tcp port 8080' > /tmp/dump.txt 2>&1 &"
if docker exec $C curl -sS -m 3 http://172.28.20.10:8080/ > /dev/null 2>&1; then echo "unexpected: the app answered"; exit 1; fi
echo "curl through the tunnel: timed out"
sleep 1
echo "-- on the app: requests arrive from the VPN address, and the reply route points the wrong way"
docker exec $A cat /tmp/dump.txt | grep -E "10.8.0.2" | head -2
docker exec $A ip route get 10.8.0.2
echo "-- fix: a return route for the VPN network via the VPN server's cloud address"
docker exec $A ip route add 10.8.0.0/24 via 172.28.20.2
docker exec $A ip route get 10.8.0.2
docker exec $C curl -sS -m 3 http://172.28.20.10:8080/
echo "-- baseline through the tunnel:"
docker exec $C ping -c 10 -i 0.2 -q 172.28.20.10 | tail -2
docker exec $C iperf3 -c 172.28.20.10 -t 3 -f m | grep -E "sender|receiver"

step "3. certificates: a client from another CA, and a certificate that is revoked after it worked"
if docker exec $C vpn-client site1 /pki/rogue; then echo "unexpected: the rogue certificate connected"; exit 1; fi
echo "rogue CA client: no tunnel. server log:"
{ docker exec $S grep -iE "VERIFY ERROR|revoked" /tmp/server.log | tail -2; docker exec $C grep -iE "VERIFY ERROR|TLS Error|revoked|certificate verify|unable to get|alert|handshake|reset|Connection" /tmp/client.log | grep -v ECONNREFUSED; } | sed -E "s/^[0-9-]+ [0-9:]+ //" | sort -u | head -6 || true
docker exec $C vpn-client site2
echo "site2 (valid, signed by our CA): connected, $(docker exec $C ip -br addr show tun0 | awk '{print $3}')"
docker run --rm -e EASYRSA_BATCH=1 -e EASYRSA_PKI=/pki/main -v vpnlab-pki:/pki vpnlab sh -c "easyrsa revoke site2 > /dev/null 2>&1; easyrsa gen-crl > /dev/null 2>&1; echo revoked site2, CRL regenerated"
if docker exec $C vpn-client site2; then echo "unexpected: a revoked certificate connected"; exit 1; fi
echo "site2 after revocation: no tunnel. server log:"
{ docker exec $S grep -iE "VERIFY ERROR|revoked" /tmp/server.log | tail -2; docker exec $C grep -iE "VERIFY ERROR|TLS Error|revoked|certificate verify|unable to get|alert|handshake|reset|Connection" /tmp/client.log | grep -v ECONNREFUSED; } | sed -E "s/^[0-9-]+ [0-9:]+ //" | sort -u | head -6 || true
docker exec $C vpn-client site1
echo "site1 still connects"

step "4. a poor link (80 ms delay with jitter, 2 percent loss) and what it does to the tunnel"
docker exec $C tc qdisc add dev eth0 root netem delay 80ms 20ms loss 2%
docker exec $C ping -c 20 -i 0.2 -q 172.28.20.10 | tail -2
docker exec $C iperf3 -c 172.28.20.10 -t 4 -f m | grep -E "sender|receiver"
echo "the tunnel stayed up under loss: $(docker exec $C ping -c 1 -W 2 -q 10.8.0.1 | grep -c '1 received') of 1 probe answered"

step "5. an outage longer than the keepalive: the client must notice and reconnect by itself"
docker exec $C tc qdisc change dev eth0 root netem loss 100%
for _ in $(seq 1 100); do docker exec $C grep -q "Inactivity timeout" /tmp/client.log && break; sleep 0.5; done
docker exec $C grep -E "Inactivity timeout" /tmp/client.log | tail -1
docker exec $C tc qdisc del dev eth0 root
for _ in $(seq 1 100); do [ "$(docker exec $C grep -c 'Initialization Sequence Completed' /tmp/client.log)" -ge 2 ] && break; sleep 0.5; done
echo "reconnected: $(docker exec $C grep -c 'Initialization Sequence Completed' /tmp/client.log) completed handshakes in the client log"
docker exec $C curl -sS -m 5 http://172.28.20.10:8080/

step "6. a path that drops big packets: small requests work, a large download hangs"
docker exec $C ip link set eth0 mtu 1400
docker exec $S iptables -I INPUT -p udp --dport 1194 -m length --length 1401:65535 -j DROP
docker exec $C vpn-client site1
docker exec $C curl -sS -m 3 http://172.28.20.10:8080/
if docker exec $C curl -sS -m 6 -o /dev/null http://172.28.20.10:8080/big.bin; then echo "unexpected: the large download worked"; exit 1; fi
echo "3 MB download: stalled (timed out), the small page above worked"
echo "-- probe the usable size through the tunnel with the do-not-fragment bit:"
best=0
for n in 1372 1300 1250 1200 1150 1100 1000 900 800; do
  if docker exec $C ping -c 1 -W 1 -M do -s $n -q 172.28.20.10 > /dev/null 2>&1; then best=$n; break; fi
done
echo "largest ping payload that passes: ${best} bytes (the link is 1400, OpenVPN and tunnel headers take the rest)"
[ "$best" -gt 0 ] && [ "$best" -lt 1372 ]
echo "-- fix: tell TCP inside the tunnel to use smaller segments (mssfix) so no packet is ever big enough to drop"
docker exec $C vpn-client site1 /pki/main "mssfix 1300"
docker exec $C curl -sS -m 10 -o /dev/null -w "3 MB download after mssfix: HTTP %{http_code}, %{size_download} bytes in %{time_total}s\n" http://172.28.20.10:8080/big.bin
echo "(large ICMP and UDP are still limited by the path: mssfix only shapes TCP, which is what the services use)"

echo; echo "openvpn lab passed"
