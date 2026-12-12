#!/bin/sh
# Roles for one image: pki (make the certificates), server (OpenVPN server), app (a service behind it),
# idle (the remote site's box; the client is started by vpn-client so a test can restart it).
set -eu

mkdir_tun() { [ -c /dev/net/tun ] || { mkdir -p /dev/net && mknod /dev/net/tun c 10 200; }; }

case "${1:-}" in
pki)
  cd /pki
  export EASYRSA_BATCH=1 EASYRSA_PKI=/pki/main EASYRSA_ALGO=ec EASYRSA_CURVE=prime256v1 EASYRSA_CERT_EXPIRE=365
  easyrsa init-pki > /dev/null
  easyrsa --req-cn="vpnlab CA" build-ca nopass > /dev/null 2>&1
  easyrsa --days=365 build-server-full server nopass > /dev/null 2>&1
  easyrsa --days=365 build-client-full site1 nopass > /dev/null 2>&1
  easyrsa --days=365 build-client-full site2 nopass > /dev/null 2>&1
  easyrsa gen-crl > /dev/null 2>&1
  # A second, unrelated CA that signs one client: the server must refuse it.
  EASYRSA_PKI=/pki/rogue easyrsa init-pki > /dev/null
  EASYRSA_PKI=/pki/rogue easyrsa --req-cn="rogue CA" build-ca nopass > /dev/null 2>&1
  EASYRSA_PKI=/pki/rogue easyrsa --days=365 build-client-full site1 nopass > /dev/null 2>&1
  openvpn --genkey tls-crypt /pki/ta.key
  chmod -R a+rX /pki
  echo "pki ready: $(ls /pki/main/issued | tr '\n' ' ')"
  ;;
server)
  mkdir_tun
  cat > /tmp/server.conf << EOF
port 1194
proto udp
dev tun
topology subnet
server 10.8.0.0 255.255.255.0
ca /pki/main/ca.crt
cert /pki/main/issued/server.crt
key /pki/main/private/server.key
dh none
tls-crypt /pki/ta.key
crl-verify /pki/main/crl.pem
push "route 172.28.20.0 255.255.255.0"
keepalive 5 20
data-ciphers AES-256-GCM
status /tmp/status.log 5
log /tmp/server.log
verb 3
${SERVER_EXTRA:-}
EOF
  exec openvpn --config /tmp/server.conf
  ;;
app)
  mkdir -p /www && echo "reached the cloud side app" > /www/index.html
  head -c 3000000 /dev/zero | tr '\0' 'x' > /www/big.bin
  iperf3 -s -D
  exec httpd -f -p 8080 -h /www
  ;;
idle)
  mkdir_tun
  exec sleep infinity
  ;;
*)
  exec "$@"
  ;;
esac
