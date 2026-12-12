FROM alpine:3.20

RUN apk add --no-cache openvpn easy-rsa iproute2 iptables iperf3 curl tcpdump busybox-extras bind-tools iputils \
 && ln -s /usr/share/easy-rsa/easyrsa /usr/local/bin/easyrsa

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
COPY vpn-client /usr/local/bin/vpn-client
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/vpn-client

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
